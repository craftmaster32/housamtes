import { render, screen } from '@testing-library/react-native';
import { DayScheduleSheet } from '@components/parking/DayScheduleSheet';
import { useParkingStore } from '@stores/parkingStore';

jest.mock('@lib/supabase', () => ({ supabase: {} }));
jest.mock('@lib/notifyHousemates', () => ({ notifyHousemates: jest.fn() }));
jest.mock('react-i18next', () => ({
  useTranslation: (): { t: (k: string, o?: { time?: string }) => string } => ({
    t: (k, o): string => (o?.time ? `${k} ${o.time}` : k),
  }),
}));

describe('DayScheduleSheet', () => {
  beforeEach(() => {
    useParkingStore.setState({
      reservations: [
        {
          id: 'r1',
          requestedBy: 'me',
          date: '2030-05-10',
          startTime: '22:00',
          endTime: '08:00',
          note: '',
          status: 'approved',
          createdAt: '2030-05-01T10:00:00Z',
          votes: [],
        },
      ],
    });
  });

  it.each([
    ['2030-05-10', '22:00 – 08:00 (parking.next_day)'],
    ['2030-05-11', 'parking.blocked_until 08:00'],
  ])('shows an overnight slot on %s as "%s"', (date, text) => {
    render(
      <DayScheduleSheet date={date} onClose={jest.fn()} currentUserId="me" now={new Date()} />
    );
    expect(screen.getByText(text)).toBeTruthy();
  });
});
