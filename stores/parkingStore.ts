import { create } from 'zustand';
import { devtools } from 'zustand/middleware';
import { supabase } from '@lib/supabase';
import { notifyHousemates } from '@lib/notifyHousemates';
import { captureError } from '@lib/errorTracking';
import { useAuthStore } from '@stores/authStore';

export type ParkingVoteChoice = 'approve' | 'reject';
export type ParkingReservationStatus = 'pending' | 'approved' | 'rejected';

export interface ParkingSession {
  id: string;
  occupant: string; // user UUID
  startTime: string;
}

export interface ParkingVote {
  userId: string;
  vote: ParkingVoteChoice;
}

export interface ParkingVoteTally {
  approveCount: number;
  rejectCount: number;
  votedCount: number;
  eligibleVoterCount: number;
  hasEveryoneVoted: boolean;
  status: ParkingReservationStatus;
}

export interface ParkingReservation {
  id: string;
  requestedBy: string; // user UUID
  date: string;
  startTime?: string; // HH:MM
  endTime?: string; // HH:MM
  note: string;
  status: ParkingReservationStatus;
  createdAt: string;
  votes: ParkingVote[];
  /** The spot was already handed to the holder during this slot (once only). */
  autoClaimed?: boolean;
}

interface ParkingStore {
  current: ParkingSession | null;
  reservations: ParkingReservation[];
  isLoading: boolean;
  error: string | null;
  clearError: () => void;
  load: (houseId: string) => Promise<void>;
  unsubscribe: () => void;
  claim: (userId: string, displayName: string, houseId: string) => Promise<void>;
  release: (houseId: string, displayName?: string) => Promise<void>;
  addReservation: (
    r: Omit<ParkingReservation, 'id' | 'createdAt' | 'status' | 'votes'>,
    displayName: string,
    houseId: string
  ) => Promise<string>;
  cancelReservation: (id: string, houseId: string) => Promise<void>;
  voteOnReservation: (
    reservationId: string,
    vote: ParkingVoteChoice,
    houseId: string
  ) => Promise<ParkingReservationStatus>;
  clearHistoryItem: (id: string) => Promise<void>;
  clearAllHistory: (houseId: string) => Promise<void>;
  checkReservationAutoApply: (houseId: string) => Promise<void>;
}

let _channel: ReturnType<typeof supabase.channel> | null = null;
let _channelHouseId: string | null = null;
// Bumped on every load() and unsubscribe(). An in-flight load compares its own
// sequence number against this before committing state or (re)subscribing, so a
// stale load can neither overwrite newer data nor recreate a channel after cleanup.
let _loadSeq = 0;
// Reservations with a vote shown on screen but not yet saved, with how many
// saves are still running for each. The auto-apply check skips them, so it
// never settles a request on a vote the server may still refuse.
const _unsavedVotes = new Map<string, number>();
// Most rows the server returns for one read (Supabase's default page size).
const MAX_ROWS_PER_READ = 1000;
// This person's latest vote on each reservation, kept from the tap until a
// load that started after the save landed. A load whose query may have run
// before the save landed keeps it on screen, so it doesn't vanish. savedAt is
// the load sequence when the save landed; unset while it is still saving.
const _savingVoteValues = new Map<string, { vote: ParkingVote; savedAt?: number }>();
// Put this person's vote on a reservation's vote list, replacing any earlier one.
function withVote(votes: ParkingVote[], mine: ParkingVote): ParkingVote[] {
  const others = votes.filter((v) => v.userId !== mine.userId);
  return [...others, mine];
}
function markVoteSaving(reservationId: string): void {
  _unsavedVotes.set(reservationId, (_unsavedVotes.get(reservationId) ?? 0) + 1);
}
function markVoteSettled(reservationId: string): void {
  const left = (_unsavedVotes.get(reservationId) ?? 1) - 1;
  if (left > 0) _unsavedVotes.set(reservationId, left);
  else _unsavedVotes.delete(reservationId);
}

// Exposed for tests so the module-level vote guards can be reset between
// cases. Not used by the app.
export function __resetParkingVoteGuards(): void {
  _unsavedVotes.clear();
  _savingVoteValues.clear();
}

export function tallyParkingReservationVotes(
  votes: ParkingVote[],
  eligibleVoterIds: string[]
): ParkingVoteTally {
  const eligibleVoters = new Set(eligibleVoterIds);
  const voteByUser = new Map<string, ParkingVoteChoice>();

  for (const vote of votes) {
    if (eligibleVoters.has(vote.userId)) {
      voteByUser.set(vote.userId, vote.vote);
    }
  }

  const currentVotes = Array.from(voteByUser.values());
  const approveCount = currentVotes.filter((vote) => vote === 'approve').length;
  const rejectCount = currentVotes.filter((vote) => vote === 'reject').length;
  const votedCount = voteByUser.size;
  const remaining = eligibleVoterIds.length - votedCount;
  const hasEveryoneVoted =
    eligibleVoterIds.length > 0 && eligibleVoterIds.every((id) => voteByUser.has(id));

  // House rule: half of the eligible voters is enough to decide. Whichever side
  // reaches half first (while ahead of the other side) wins — e.g. with two
  // voters, the first vote decides.
  const half = eligibleVoterIds.length / 2;

  let status: ParkingReservationStatus = 'pending';
  // Resolve early when the leader can no longer be overtaken by remaining votes
  if (approveCount > rejectCount + remaining) {
    status = 'approved';
  } else if (rejectCount > approveCount + remaining) {
    status = 'rejected';
  } else if (approveCount > 0 && approveCount >= half && approveCount > rejectCount) {
    status = 'approved';
  } else if (rejectCount > 0 && rejectCount >= half && rejectCount > approveCount) {
    status = 'rejected';
  } else if (hasEveryoneVoted && approveCount > rejectCount) {
    status = 'approved';
  } else if (hasEveryoneVoted && rejectCount > approveCount) {
    status = 'rejected';
  }

  return {
    approveCount,
    rejectCount,
    votedCount,
    eligibleVoterCount: eligibleVoterIds.length,
    hasEveryoneVoted,
    status,
  };
}

function toMinutes(time: string): number {
  const [h, m] = time.split(':').map(Number);
  return h * 60 + (m ?? 0);
}

// Mirrors the parking-check cron's due-time check (#6a/#6b): a pending
// reservation is "due" once its date/start-time has arrived. `offsetMinutes`
// shifts the due time earlier — used by isVoteChangeLocked to close vote
// changes ahead of the actual deadline. Built from Date arithmetic (rather
// than comparing date strings) so a large offset can correctly push the
// threshold into the previous day.
export function isReservationPastDue(
  date: string,
  startTime?: string,
  now: Date = new Date(),
  offsetMinutes = 0
): boolean {
  const [year, month, day] = date.split('-').map(Number);
  const startMinutes = startTime ? toMinutes(startTime) : 0;
  const dueDate = new Date(year, month - 1, day, 0, startMinutes - offsetMinutes);
  return now.getTime() >= dueDate.getTime();
}

// Once inside this window before the due time, members who already voted can
// no longer change their vote — non-voters can still cast a fresh vote until
// isReservationPastDue is true.
const VOTE_CHANGE_LOCK_MINUTES = 30;

export function isVoteChangeLocked(
  date: string,
  startTime?: string,
  now: Date = new Date()
): boolean {
  return isReservationPastDue(date, startTime, now, VOTE_CHANGE_LOCK_MINUTES);
}

// An approved reservation for someone else whose slot is running right now
// while a different person's car is still in the spot — the occupant needs to
// move. Returns null when there is no such clash.
export function findBlockedReservation(
  current: ParkingSession | null,
  reservations: ParkingReservation[],
  now: Date = new Date()
): ParkingReservation | null {
  if (!current) return null;
  const today = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
  const nowMinutes = now.getHours() * 60 + now.getMinutes();
  return (
    reservations.find((r) => {
      if (r.status !== 'approved' || r.date !== today) return false;
      if (r.requestedBy === current.occupant) return false;
      const start = r.startTime ? toMinutes(r.startTime) : 0;
      const end = r.endTime ? toMinutes(r.endTime) : 24 * 60;
      return nowMinutes >= start && nowMinutes < end;
    }) ?? null
  );
}

// The moment a reservation's slot ends, in device-local time: its end time on
// its date, or the following midnight for an open-ended / all-day slot.
function reservationEndsAt(r: ParkingReservation): Date {
  const [y, m, d] = r.date.split('-').map(Number);
  const endMinutes = r.endTime ? toMinutes(r.endTime) : 24 * 60;
  return new Date(y, m - 1, d, 0, endMinutes);
}

// The holder's car is still marked in the spot after their reserved slot ended,
// and they parked before it ended (so a fresh claim afterwards is left alone).
// Returns that reservation — the spot should be freed — or null.
export function findEndedReservation(
  current: ParkingSession | null,
  reservations: ParkingReservation[],
  now: Date = new Date()
): ParkingReservation | null {
  if (!current) return null;
  const parkedAt = new Date(current.startTime).getTime();
  if (Number.isNaN(parkedAt)) return null;
  // Back-to-back bookings: while another of the holder's slots is running,
  // the spot stays theirs.
  const today = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
  const nowMinutes = now.getHours() * 60 + now.getMinutes();
  const hasRunningSlot = reservations.some((r) => {
    if (r.status !== 'approved' || r.requestedBy !== current.occupant || r.date !== today) {
      return false;
    }
    const start = r.startTime ? toMinutes(r.startTime) : 0;
    const end = r.endTime ? toMinutes(r.endTime) : 24 * 60;
    return nowMinutes >= start && nowMinutes < end;
  });
  if (hasRunningSlot) return null;
  return (
    reservations.find((r) => {
      if (r.status !== 'approved' || r.requestedBy !== current.occupant) return false;
      const endsAt = reservationEndsAt(r).getTime();
      return endsAt <= now.getTime() && parkedAt < endsAt;
    }) ?? null
  );
}

export interface ConflictResult {
  conflict: string | null;
  warning: string | null;
}

export function isDateConflict(
  date: string,
  startTime: string | undefined,
  endTime: string | undefined,
  reservations: ParkingReservation[],
  resolveName?: (id: string) => string
): ConflictResult {
  const sameDay = reservations.filter(
    (r) => r.date === date && (r.status === 'approved' || r.status === 'pending')
  );
  if (sameDay.length === 0) return { conflict: null, warning: null };

  let smallestGap = Infinity;
  let gapWarning: string | null = null;

  for (const r of sameDay) {
    const name = resolveName ? resolveName(r.requestedBy) : r.requestedBy;
    const label = r.status === 'approved' ? 'reserved' : 'pending';

    if (!startTime && !endTime && !r.startTime && !r.endTime) {
      // Both sides all-day → hard conflict
      return { conflict: `${name} already has the spot ${label} on this day`, warning: null };
    }

    if (startTime && endTime && r.startTime && r.endTime) {
      // Both fully timed → overlap / gap logic
      const newStart = toMinutes(startTime);
      const newEnd = toMinutes(endTime);
      const exStart = toMinutes(r.startTime);
      const exEnd = toMinutes(r.endTime);

      if (newStart < exEnd && newEnd > exStart) {
        return {
          conflict: `Overlaps with ${name}'s ${label} slot (${r.startTime}–${r.endTime})`,
          warning: null,
        };
      }

      const gap = newStart >= exEnd ? newStart - exEnd : exStart - newEnd;
      if (gap < smallestGap) {
        smallestGap = gap;
        if (gap <= 15) {
          gapWarning = `Only ${gap} min between your slot and ${name}'s — very tight, coordinate timing.`;
        } else if (gap <= 60) {
          gapWarning = `${name} has the spot ${gap} min before/after yours — times are close.`;
        }
      }
    } else {
      // Exactly one of startTime/endTime is set — user is mid-entry; don't block.
      if (Boolean(startTime) !== Boolean(endTime)) {
        return { conflict: null, warning: null };
      }
      // All-day candidate vs timed existing, or timed candidate vs all-day existing → hard conflict.
      return {
        conflict: `${name} has the spot ${label} on this day — exact times may overlap.`,
        warning: null,
      };
    }
  }

  return { conflict: null, warning: gapWarning };
}

export const useParkingStore = create<ParkingStore>()(
  devtools(
    (set, get) => ({
      current: null,
      reservations: [],
      isLoading: true,
      error: null,
      clearError: (): void => set({ error: null }),
      load: async (houseId: string): Promise<void> => {
        if (houseId !== useAuthStore.getState().houseId) {
          console.warn('[parking] house ID mismatch — aborting load');
          set({ isLoading: false });
          return;
        }
        const seq = ++_loadSeq;
        try {
          const [sessionRes, reservRes] = await Promise.all([
            supabase
              .from('parking_sessions')
              .select('*')
              .eq('house_id', houseId)
              .eq('is_active', true)
              .order('start_time', { ascending: false })
              .limit(1),
            supabase
              .from('parking_reservations')
              .select('*, parking_reservation_votes(user_id, vote)')
              .eq('house_id', houseId)
              .order('date'),
          ]);
          if (sessionRes.error) throw sessionRes.error;
          if (reservRes.error) throw reservRes.error;

          const sessionRow = (sessionRes.data ?? [])[0] ?? null;
          const current: ParkingSession | null = sessionRow
            ? { id: sessionRow.id, occupant: sessionRow.occupant, startTime: sessionRow.start_time }
            : null;
          const loaded: ParkingReservation[] = (reservRes.data ?? []).map((r) => ({
            id: r.id,
            requestedBy: r.requested_by,
            date: r.date,
            startTime: r.start_time ?? undefined,
            endTime: r.end_time ?? undefined,
            note: r.note ?? '',
            status: r.status as ParkingReservationStatus,
            createdAt: r.created_at,
            votes: ((r.parking_reservation_votes ?? []) as { user_id: string; vote: string }[]).map(
              (v) => ({ userId: v.user_id, vote: v.vote as ParkingVoteChoice })
            ),
            autoClaimed: r.auto_claimed === true,
          }));
          // A vote this load may have missed stays on screen: it is still saving,
          // or it landed after this load started. Everyone else's votes come
          // from the server.
          const reservations = loaded.map((r) => {
            const mine = _savingVoteValues.get(r.id);
            const mayBeMissing = mine && (mine.savedAt === undefined || mine.savedAt >= seq);
            return mine && mayBeMissing ? { ...r, votes: withVote(r.votes, mine.vote) } : r;
          });
          // A newer load (or unsubscribe) superseded this one — drop its result.
          if (seq !== _loadSeq) return;
          set({ current, reservations, isLoading: false, error: null });
          // This load started after these saves landed, so it has them.
          for (const [id, mine] of _savingVoteValues) {
            if (mine.savedAt !== undefined && mine.savedAt < seq) _savingVoteValues.delete(id);
          }
          await get().checkReservationAutoApply(houseId);
        } catch (err) {
          captureError(err, { store: 'parking', houseId });
          // A newer load (or unsubscribe) superseded this one — drop its result.
          if (seq !== _loadSeq) return;
          set({ isLoading: false, error: 'Could not load parking data. Please try again.' });
        }

        // Superseded by a newer load or an unsubscribe while fetching — leave the
        // existing subscription (if any) untouched and never recreate one here.
        if (seq !== _loadSeq) return;
        // Already subscribed for this house: realtime-triggered reloads must not
        // tear the channel down and recreate it on every event.
        if (_channel && _channelHouseId === houseId) return;
        if (_channel) {
          supabase.removeChannel(_channel);
        }
        _channelHouseId = houseId;
        _channel = supabase
          .channel(`parking:${houseId}`)
          .on(
            'postgres_changes',
            {
              event: '*',
              schema: 'public',
              table: 'parking_sessions',
              filter: `house_id=eq.${houseId}`,
            },
            () => {
              get().load(houseId);
            }
          )
          .on(
            'postgres_changes',
            {
              event: '*',
              schema: 'public',
              table: 'parking_reservations',
              filter: `house_id=eq.${houseId}`,
            },
            () => {
              get().load(houseId);
            }
          )
          .on(
            'postgres_changes',
            {
              event: '*',
              schema: 'public',
              table: 'parking_reservation_votes',
              filter: `house_id=eq.${houseId}`,
            },
            () => {
              get().load(houseId);
            }
          )
          .subscribe();
      },
      unsubscribe: (): void => {
        // Invalidate any in-flight load so it cannot resubscribe after this cleanup.
        _loadSeq++;
        if (_channel) {
          supabase.removeChannel(_channel);
          _channel = null;
          _channelHouseId = null;
        }
      },
      claim: async (userId, displayName, houseId): Promise<void> => {
        if (!userId) throw new Error('User ID is required to claim parking');

        // Abort if initial load is still in flight — local state may be stale
        if (get().isLoading) throw new Error('Still loading parking data, please try again');

        // Use already-loaded realtime state instead of a separate round-trip SELECT
        if (get().current) throw new Error('Parking spot is already taken');

        // Block if another housemate has an approved reservation covering right now
        const now = new Date();
        const todayStr = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
        const nowMinutes = now.getHours() * 60 + now.getMinutes();
        const conflictingReservation = get().reservations.find((r) => {
          if (r.status !== 'approved' || r.date !== todayStr || r.requestedBy === userId)
            return false;
          const start = r.startTime
            ? parseInt(r.startTime.split(':')[0], 10) * 60 + parseInt(r.startTime.split(':')[1], 10)
            : 0;
          const end = r.endTime
            ? parseInt(r.endTime.split(':')[0], 10) * 60 + parseInt(r.endTime.split(':')[1], 10)
            : 24 * 60;
          return nowMinutes >= start && nowMinutes < end;
        });
        if (conflictingReservation) {
          throw new Error('The spot is reserved by a housemate right now');
        }

        // Optimistic update — feels instant, reverts on failure
        const optimistic: ParkingSession = {
          id: 'optimistic',
          occupant: userId,
          startTime: now.toISOString(),
        };
        set({ current: optimistic });

        try {
          const { data, error } = await supabase
            .from('parking_sessions')
            .insert({ house_id: houseId, occupant: userId, is_active: true })
            .select()
            .single();
          if (error) {
            set({ current: null });
            captureError(error, { context: 'claim-parking', houseId });
            throw new Error('Could not claim the parking spot. Please try again.');
          }
          set({ current: { id: data.id, occupant: data.occupant, startTime: data.start_time } });
          notifyHousemates({
            houseId,
            excludeUserId: userId,
            copyKey: 'parking_claimed',
            copyParams: { name: displayName },
            data: { screen: 'parking' },
            notificationType: 'parking_claimed',
          });
        } catch (err) {
          set({ current: null });
          throw err;
        }
      },
      release: async (houseId: string, displayName?: string): Promise<void> => {
        const previous = get().current;
        if (!previous) return;

        // Claim is still in flight — the DB row doesn't exist yet, so the UPDATE would be a no-op
        if (previous.id === 'optimistic')
          throw new Error('Claim is still in progress, please wait a moment');

        try {
          // Optimistic update — feels instant, reverts on failure
          set({ current: null });

          const { data: updated, error } = await supabase
            .from('parking_sessions')
            .update({ is_active: false })
            .eq('id', previous.id)
            .eq('house_id', houseId)
            .select();
          if (error) throw error;
          if (!updated?.length)
            throw new Error('No rows updated: parking session not found or already inactive');

          // Notification fires in background — doesn't block the UI
          let notifyUserId = '';
          supabase.auth
            .getSession()
            .then(({ data: sessionData }) => {
              notifyUserId = sessionData.session?.user.id ?? '';
              if (notifyUserId) {
                return notifyHousemates({
                  houseId,
                  excludeUserId: notifyUserId,
                  copyKey: 'parking_freed',
                  copyParams: { name: displayName ?? '' },
                  data: { screen: 'parking' },
                  notificationType: 'parking_claimed',
                });
              }
            })
            .catch((err) =>
              captureError(err, { context: 'notify-release', houseId, userId: notifyUserId })
            );
        } catch (err) {
          set({ current: previous });
          captureError(err, { context: 'release-parking', houseId });
          throw new Error('Could not release the parking spot. Please try again.');
        }
      },
      addReservation: async (data, displayName, houseId): Promise<string> => {
        if (!houseId || !data.requestedBy) {
          throw new Error('Please wait while your profile loads before reserving a parking spot.');
        }
        const { data: inserted, error } = await supabase
          .from('parking_reservations')
          .insert({
            house_id: houseId,
            requested_by: data.requestedBy,
            date: data.date,
            start_time: data.startTime ?? null,
            end_time: data.endTime ?? null,
            note: data.note,
          })
          .select()
          .single();
        if (error) {
          captureError(error, { context: 'add-reservation', houseId });
          throw new Error('Could not save the reservation. Please try again.');
        }
        const r: ParkingReservation = {
          id: inserted.id,
          requestedBy: inserted.requested_by,
          date: inserted.date,
          startTime: inserted.start_time ?? undefined,
          endTime: inserted.end_time ?? undefined,
          note: inserted.note ?? '',
          status: 'pending',
          createdAt: inserted.created_at,
          votes: [],
        };
        const alreadyPresent = get().reservations.some((res) => res.id === r.id);
        if (alreadyPresent) {
          set({ reservations: get().reservations.map((res) => (res.id === r.id ? r : res)) });
        } else {
          set({ reservations: [r, ...get().reservations] });
        }
        const timeRange = data.startTime
          ? `${data.startTime}${data.endTime ? `–${data.endTime}` : ''}`
          : '';
        void notifyHousemates({
          houseId,
          excludeUserId: data.requestedBy,
          copyKey: 'parking_dibs',
          copyParams: {
            name: displayName,
            date: data.date,
            time: timeRange,
            note: data.note ?? '',
          },
          data: { screen: 'parking' },
          notificationType: 'parking_reservation',
        }).catch((notifyErr) => captureError(notifyErr, { context: 'notify-housemates', houseId }));
        return r.id;
      },
      cancelReservation: async (id, houseId): Promise<void> => {
        const userId = useAuthStore.getState().profile?.id ?? '';
        try {
          const reservation = get().reservations.find((r) => r.id === id);
          const { error } = await supabase.from('parking_reservations').delete().eq('id', id);
          if (error) {
            captureError(error, { context: 'cancel-reservation', houseId, userId });
            throw new Error('Could not cancel the reservation. Please try again.');
          }
          set({ reservations: get().reservations.filter((r) => r.id !== id) });
          const current = get().current;
          if (reservation && current && current.occupant === reservation.requestedBy) {
            const today = new Date();
            const todayStr = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, '0')}-${String(today.getDate()).padStart(2, '0')}`;
            if (reservation.date === todayStr) {
              await get().release(houseId);
            }
          }
        } catch (err) {
          if (err instanceof Error) throw err;
          captureError(err, { context: 'cancel-reservation', houseId, userId });
          throw new Error('Could not cancel the reservation. Please try again.');
        }
      },
      voteOnReservation: async (
        reservationId,
        vote,
        houseId
      ): Promise<ParkingReservationStatus> => {
        let userId = '';
        // This person's vote before the tap, kept until the new vote is saved.
        let rollback: { previous: ParkingReservation['votes'][number] | undefined } | null = null;
        // True while this call holds the one-save-at-a-time guard. It is let go
        // only once the vote is saved or, if it failed, taken back off screen,
        // so no other vote can start in between and keep the unsaved one.
        let holdsGuard = false;
        try {
          const { data: sessionData } = await supabase.auth.getSession();
          userId = sessionData.session?.user.id ?? '';
          if (!userId) throw new Error('Not signed in');

          // Guard: only allow voting on pending reservations; requester cannot vote on their own request
          const localReservation = get().reservations.find((r) => r.id === reservationId);
          if (!localReservation) throw new Error('Reservation not found');
          if (localReservation.status !== 'pending')
            throw new Error('This request is no longer pending');
          if (userId === localReservation.requestedBy)
            throw new Error('You cannot vote on your own request');
          if (isReservationPastDue(localReservation.date, localReservation.startTime))
            throw new Error('Voting has closed for this reservation');
          const alreadyVoted = localReservation.votes.some((v) => v.userId === userId);
          if (alreadyVoted && isVoteChangeLocked(localReservation.date, localReservation.startTime))
            throw new Error('Your vote is locked in — the deadline is approaching');

          // Show the vote at once: on a slow server the round trips below take
          // seconds, and the button looked like it did nothing until they ended.
          // One vote save per request at a time, from any screen: a second tap
          // while the first is still saving could otherwise be rolled back onto
          // a vote the server never stored.
          if (_unsavedVotes.has(reservationId))
            throw new Error('Your last vote is still saving. Please wait a moment.');

          rollback = {
            previous: localReservation.votes.find((v) => v.userId === userId),
          };
          markVoteSaving(reservationId);
          _savingVoteValues.set(reservationId, { vote: { userId, vote } });
          holdsGuard = true;
          set({
            reservations: get().reservations.map((r) => {
              if (r.id !== reservationId) return r;
              const existing = r.votes.findIndex((v) => v.userId === userId);
              const updatedVotes =
                existing >= 0
                  ? r.votes.map((v, i) => (i === existing ? { userId, vote } : v))
                  : [...r.votes, { userId, vote }];
              return { ...r, votes: updatedVotes };
            }),
          });

          const { error: voteError } = await supabase
            .from('parking_reservation_votes')
            .upsert(
              { reservation_id: reservationId, house_id: houseId, user_id: userId, vote },
              { onConflict: 'reservation_id,user_id' }
            );
          if (voteError) {
            captureError(voteError, { context: 'vote-reservation', reservationId });
            throw new Error('Could not save your vote. Please try again.');
          }
          // Saved: a later failure (reading the tally) must not take it back off.
          rollback = null;
          // Saved. Loads that started before now may still miss it.
          _savingVoteValues.set(reservationId, { vote: { userId, vote }, savedAt: _loadSeq });
          markVoteSettled(reservationId);
          // A load that ran before the save landed may have dropped it from
          // the screen: put it back.
          set({
            reservations: get().reservations.map((r) =>
              r.id === reservationId ? { ...r, votes: withVote(r.votes, { userId, vote }) } : r
            ),
          });
          holdsGuard = false;

          // The tally and the authoritative member list (don't trust
          // caller-supplied IDs) don't depend on each other: read both at once.
          const [
            { data: allVotes, error: selectError },
            { data: memberRows, error: membersError },
          ] = await Promise.all([
            supabase
              .from('parking_reservation_votes')
              .select('user_id, vote')
              .eq('reservation_id', reservationId),
            supabase.from('house_members').select('user_id').eq('house_id', houseId),
          ]);
          if (selectError) {
            captureError(selectError, { context: 'vote-tally', reservationId });
            throw new Error('Could not read vote tally. Please try again.');
          }
          if (membersError) {
            captureError(membersError, { context: 'vote-members', houseId });
            throw new Error('Could not read house members. Please try again.');
          }

          const voterIds = ((memberRows ?? []) as { user_id: string }[])
            .map((m) => m.user_id)
            .filter((id) => id !== localReservation.requestedBy);
          const votes = ((allVotes ?? []) as { user_id: string; vote: ParkingVoteChoice }[]).map(
            (row) => ({ userId: row.user_id, vote: row.vote })
          );
          const voteTally = tallyParkingReservationVotes(votes, voterIds);
          const newStatus = voteTally.status;

          let statusWasUpdated = false;
          if (newStatus !== 'pending') {
            const { data: updated, error: updateError } = await supabase
              .from('parking_reservations')
              .update({ status: newStatus })
              .eq('id', reservationId)
              .eq('status', 'pending') // guard against concurrent finalisation
              .select();
            if (updateError) {
              captureError(updateError, { context: 'vote-status-update', reservationId });
              throw new Error('Could not update reservation status. Please try again.');
            }
            statusWasUpdated = (updated?.length ?? 0) > 0;

            if (statusWasUpdated && newStatus === 'approved') {
              notifyHousemates({
                houseId,
                excludeUserId: userId,
                includeUserIds: [localReservation.requestedBy],
                copyKey: 'parking_approved',
                copyParams: {
                  date: localReservation.date,
                  time: localReservation.startTime ?? '',
                },
                data: { screen: 'parking' },
                notificationType: 'parking_reservation',
              });
            }
            if (statusWasUpdated && newStatus === 'rejected') {
              notifyHousemates({
                houseId,
                excludeUserId: userId,
                includeUserIds: [localReservation.requestedBy],
                copyKey: 'parking_rejected',
                copyParams: { date: localReservation.date },
                data: { screen: 'parking' },
                notificationType: 'parking_reservation',
              });
            }
          } else {
            // Vote cast but still pending — let whoever hasn't voted yet know a
            // housemate just voted and it's their turn to weigh in.
            const voterName = useAuthStore.getState().profile?.name ?? '';
            const votedUserIds = new Set(votes.map((v) => v.userId));
            const nonVoterIds = voterIds.filter((id) => !votedUserIds.has(id));
            if (nonVoterIds.length > 0) {
              notifyHousemates({
                houseId,
                excludeUserId: userId,
                includeUserIds: nonVoterIds,
                copyKey: 'parking_voted',
                copyParams: { name: voterName, date: localReservation.date },
                data: { screen: 'parking' },
                notificationType: 'parking_reservation',
              }).catch((err) =>
                captureError(err, { context: 'notify-non-voters', houseId, userId })
              );
            }
            notifyHousemates({
              houseId,
              excludeUserId: userId,
              includeUserIds: [localReservation.requestedBy],
              copyKey: 'parking_vote_progress',
              copyParams: {
                date: localReservation.date,
                votesIn: voteTally.votedCount,
                votesTotal: voteTally.eligibleVoterCount,
              },
              data: { screen: 'parking' },
              notificationType: 'parking_reservation',
            }).catch((err) =>
              captureError(err, { context: 'notify-requester-vote-progress', houseId, userId })
            );
          }

          // The vote is already shown; add the new status while realtime syncs.
          if (statusWasUpdated) {
            set({
              reservations: get().reservations.map((r) =>
                r.id === reservationId ? { ...r, status: newStatus } : r
              ),
            });
          }

          return statusWasUpdated ? newStatus : 'pending';
        } catch (err) {
          if (holdsGuard) _savingVoteValues.delete(reservationId);
          // The vote didn't save: put back only this person's vote as it was
          // before the tap. Other housemates' votes that arrived meanwhile stay,
          // and a newer vote of theirs that replaced this one is left alone.
          if (rollback) {
            const { previous } = rollback;
            set({
              reservations: get().reservations.map((r) => {
                if (r.id !== reservationId) return r;
                const mine = r.votes.find((v) => v.userId === userId);
                if (!mine || mine.vote !== vote) return r;
                const others = r.votes.filter((v) => v.userId !== userId);
                return { ...r, votes: previous ? [...others, previous] : others };
              }),
            });
            // The screen can't tell this failed vote from the same vote saved
            // meanwhile from another device, so check with the server.
            void get()
              .load(houseId)
              .catch(() => undefined);
          }
          // Let the next vote start only now that this one is off the screen.
          if (holdsGuard) markVoteSettled(reservationId);
          if (err instanceof Error) throw err;
          captureError(err, { context: 'vote-reservation', reservationId, houseId, userId });
          throw new Error('Could not save your vote. Please try again.');
        }
      },
      clearHistoryItem: async (id): Promise<void> => {
        const userId = useAuthStore.getState().profile?.id ?? '';
        try {
          const reservation = get().reservations.find((r) => r.id === id);
          if (!reservation) throw new Error('Reservation not found');
          const now = new Date();
          const todayStr = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
          if (reservation.date >= todayStr)
            throw new Error('Cannot clear a future or current reservation');

          const { error } = await supabase.from('parking_reservations').delete().eq('id', id);
          if (error) {
            captureError(error, { context: 'clear-history-item', id, userId });
            throw new Error('Could not clear this item. Please try again.');
          }
          set({ reservations: get().reservations.filter((r) => r.id !== id) });
        } catch (err) {
          if (err instanceof Error) throw err;
          captureError(err, { context: 'clear-history-item', id, userId });
          throw new Error('Could not clear this item. Please try again.');
        }
      },
      clearAllHistory: async (houseId: string): Promise<void> => {
        const userId = useAuthStore.getState().profile?.id ?? '';
        try {
          const { reservations } = get();
          const now = new Date();
          const todayStr = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
          const historyIds = reservations.filter((r) => r.date < todayStr).map((r) => r.id);
          if (historyIds.length === 0) return;
          const { error } = await supabase
            .from('parking_reservations')
            .delete()
            .eq('house_id', houseId)
            .in('id', historyIds);
          if (error) throw error;
          set({ reservations: get().reservations.filter((r) => r.date >= todayStr) });
        } catch (err) {
          captureError(err, { context: 'clear-all-history', houseId, userId });
          throw new Error('Could not clear history. Please try again.');
        }
      },
      checkReservationAutoApply: async (houseId: string): Promise<void> => {
        try {
          const now = new Date();
          const todayStr = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
          const nowMinutes = now.getHours() * 60 + now.getMinutes();

          // Resolve pending reservations: past-due ones by the same logic as the
          // cron, and upcoming ones whose votes already decide the outcome (e.g. a
          // vote cast before the "half is enough" rule, or a member who left).
          const pending = get().reservations.filter(
            (r) => r.status === 'pending' && !_unsavedVotes.has(r.id)
          );
          if (pending.length > 0) {
            // Decide from the votes the server holds now, never from the screen:
            // the screen can show a vote that is still saving, one that failed
            // and was taken back, or miss one cast on another device.
            const [
              { data: memberRows, error: membersError },
              { data: voteRows, error: votesError, count: voteCount },
            ] = await Promise.all([
              supabase.from('house_members').select('user_id').eq('house_id', houseId),
              supabase
                .from('parking_reservation_votes')
                .select('reservation_id, user_id, vote', { count: 'exact' })
                .in(
                  'reservation_id',
                  pending.map((r) => r.id)
                ),
            ]);
            const memberIds = ((memberRows ?? []) as { user_id: string }[]).map((m) => m.user_id);
            if (votesError) {
              captureError(votesError, { context: 'checkReservationAutoApply:votes', houseId });
            }
            // The server returns at most one page of rows. If some votes were
            // left out, settling could count too few of them, so settle nothing.
            const gotRows = (voteRows ?? []).length;
            const votesComplete =
              voteCount === null || voteCount === undefined
                ? gotRows < MAX_ROWS_PER_READ
                : gotRows >= voteCount;
            const serverVotes = (
              (voteRows ?? []) as { reservation_id: string; user_id: string; vote: string }[]
            ).map((v) => ({
              reservationId: v.reservation_id,
              userId: v.user_id,
              vote: v.vote as ParkingVoteChoice,
            }));

            // Without the server's votes nothing can be settled safely.
            for (const r of votesError || !votesComplete ? [] : pending) {
              const votes: ParkingVote[] = serverVotes
                .filter((v) => v.reservationId === r.id)
                .map(({ userId, vote }) => ({ userId, vote }));
              const isDue = isReservationPastDue(r.date, r.startTime, now);
              // Without the member list we can't tell who still has to vote, so only
              // past-due reservations (which resolve on the cast votes) are safe.
              if (!isDue && membersError) continue;
              const voterIds = membersError
                ? votes.map((v) => v.userId).filter((id) => id !== r.requestedBy)
                : memberIds.filter((id) => id !== r.requestedBy);
              const tally = tallyParkingReservationVotes(votes, voterIds);
              if (!isDue && tally.status === 'pending') continue;
              const resolvedStatus: ParkingReservationStatus = isDue
                ? tally.approveCount > tally.rejectCount
                  ? 'approved'
                  : 'rejected'
                : tally.status;
              const { data: updated, error: updateErr } = await supabase
                .from('parking_reservations')
                .update({ status: resolvedStatus })
                .eq('id', r.id)
                .eq('status', 'pending')
                .select('id');
              if (updateErr) {
                captureError(updateErr, {
                  context: 'checkReservationAutoApply:updateStatus',
                  houseId,
                  reservationId: r.id,
                });
                continue;
              }
              if (updated?.length) {
                set({
                  reservations: get().reservations.map((res) =>
                    res.id === r.id ? { ...res, status: resolvedStatus } : res
                  ),
                });
              }
            }
          }

          // The holder's slot is over but their car is still marked in the spot —
          // free it, so the spot doesn't stay "taken" for days.
          const ended = findEndedReservation(get().current, get().reservations, now);
          const endedSession = ended ? get().current : null;
          if (endedSession && endedSession.id !== 'optimistic') {
            const { data: freed, error: freeError } = await supabase
              .from('parking_sessions')
              .update({ is_active: false })
              .eq('id', endedSession.id)
              .eq('house_id', houseId)
              .eq('is_active', true)
              .select('id');
            if (freeError) {
              captureError(freeError, {
                context: 'checkReservationAutoApply:releaseEnded',
                houseId,
              });
            } else if (freed?.length && get().current?.id === endedSession.id) {
              set({ current: null });
            }
          }

          const { current, reservations } = get();

          const dueReservation = reservations.find((r) => {
            if (r.status !== 'approved' || r.date !== todayStr) return false;
            const startMinutes = r.startTime ? toMinutes(r.startTime) : 0;
            const endMinutes = r.endTime ? toMinutes(r.endTime) : 24 * 60;
            return nowMinutes >= startMinutes && nowMinutes < endMinutes;
          });
          // The spot is handed to the holder only once per reservation — if they
          // leave early and free it, it is not grabbed back for them.
          if (!dueReservation || dueReservation.autoClaimed) return;

          const markAutoClaimed = async (): Promise<void> => {
            const { error: flagError } = await supabase
              .from('parking_reservations')
              .update({ auto_claimed: true })
              .eq('id', dueReservation.id);
            if (flagError) {
              captureError(flagError, {
                context: 'checkReservationAutoApply:markAutoClaimed',
                houseId,
              });
              return;
            }
            set({
              reservations: get().reservations.map((res) =>
                res.id === dueReservation.id ? { ...res, autoClaimed: true } : res
              ),
            });
          };

          // The holder already has the spot — just record it.
          if (current?.occupant === dueReservation.requestedBy) {
            await markAutoClaimed();
            return;
          }

          // Someone else is still parked: they get warned, and the spot becomes
          // the holder's as soon as it is freed (the next check after release).
          if (current) return;

          const { data: activeCheck, error: activeCheckError } = await supabase
            .from('parking_sessions')
            .select('id')
            .eq('house_id', houseId)
            .eq('is_active', true)
            .maybeSingle();
          if (activeCheckError) {
            captureError(activeCheckError, {
              context: 'checkReservationAutoApply:activeSessionCheck',
              houseId,
            });
            return;
          }
          if (activeCheck) return;

          const { data, error } = await supabase
            .from('parking_sessions')
            .insert({ house_id: houseId, occupant: dueReservation.requestedBy, is_active: true })
            .select()
            .single();
          if (error) {
            captureError(error, { context: 'checkReservationAutoApply:insertSession', houseId });
          } else if (data) {
            set({
              current: { id: data.id, occupant: data.occupant, startTime: data.start_time },
            });
            await markAutoClaimed();
          }
        } catch (err) {
          captureError(err, { context: 'checkReservationAutoApply', houseId });
        }
      },
    }),
    { name: 'parking-store' }
  )
);
