import { openGoogleCalendar, webEvent } from '@utils/calendarWeb';

function datesFor(event: Parameters<typeof openGoogleCalendar>[0]): string {
  const open = jest.fn();
  (globalThis as unknown as { window: { open: jest.Mock } }).window = { open };
  openGoogleCalendar(event);
  const url = new URL(open.mock.calls[0][0] as string);
  return url.searchParams.get('dates') ?? '';
}

describe('calendar web links', () => {
  afterEach(() => {
    delete (globalThis as unknown as { window?: unknown }).window;
  });

  it('ends a booking over several days on its last day', () => {
    expect(
      datesFor({
        title: 'Parking',
        date: '2027-01-01',
        startTime: '22:00',
        endTime: '10:00',
        endDate: '2027-01-03',
      })
    ).toBe('20270101T220000/20270103T100000');
    expect(datesFor({ title: 'Parking', date: '2027-01-04', endDate: '2027-01-06' })).toBe(
      '20270104/20270107'
    );
  });

  it('ends an overnight slot the next morning', () => {
    expect(
      datesFor({ title: 'Parking', date: '2027-01-01', startTime: '22:00', endTime: '08:00' })
    ).toBe('20270101T220000/20270102T080000');
  });

  it('keeps a same-day slot on its day', () => {
    expect(
      datesFor({ title: 'Parking', date: '2027-01-01', startTime: '09:00', endTime: '13:00' })
    ).toBe('20270101T090000/20270101T130000');
  });

  it('gives a parking tile the whole booking, from its first day', () => {
    const tile = {
      id: 'pk-1-2027-01-02',
      sourceId: '1',
      date: '2027-01-02',
      startDate: '2027-01-01',
      endDate: '2027-01-03',
      title: 'Parking',
      type: 'parking' as const,
      startTime: '22:00',
      endTime: '10:00',
    };
    expect(webEvent(tile)).toEqual({
      title: 'Parking',
      date: '2027-01-01',
      startTime: '22:00',
      endTime: '10:00',
      endDate: '2027-01-03',
    });
  });
});
