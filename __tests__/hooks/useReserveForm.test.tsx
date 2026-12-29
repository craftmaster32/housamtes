import { act, renderHook } from '@testing-library/react-native';
import { useReserveForm, type ReserveForm } from '@hooks/useReserveForm';
import { useParkingStore } from '@stores/parkingStore';

jest.mock('@lib/supabase', () => ({ supabase: {} }));
jest.mock('@lib/notifyHousemates', () => ({ notifyHousemates: jest.fn() }));
jest.mock('react-i18next', () => ({
  useTranslation: (): { t: (k: string) => string } => ({ t: (k: string): string => k }),
}));

const addReservation = jest.fn().mockResolvedValue('new-id');
const onDone = jest.fn();

function renderForm(): { current: ReserveForm } {
  return renderHook(() =>
    useReserveForm({
      myId: 'me',
      myName: 'Me',
      houseId: 'house-1',
      reservations: [],
      current: null,
      onDone,
    })
  ).result;
}

describe('useReserveForm', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    useParkingStore.setState({ addReservation });
  });

  it('saves a slot that ends the next day', async () => {
    const form = renderForm();
    act(() => {
      form.current.setDate('2030-05-10');
      form.current.setStartTime('22:00');
      form.current.setEndTime('08:00');
    });
    expect(form.current.endsNextDay).toBe(true);

    await act(() => form.current.handleSave());

    expect(addReservation).toHaveBeenCalledWith(
      expect.objectContaining({ date: '2030-05-10', startTime: '22:00', endTime: '08:00' }),
      'Me',
      'house-1'
    );
    expect(onDone).toHaveBeenCalled();
  });

  it('saves a booking over several days with its end day', async () => {
    const form = renderForm();
    act(() => {
      form.current.setDate('2030-05-10');
      form.current.setEndDate('2030-05-12');
      form.current.setStartTime('22:00');
      form.current.setEndTime('10:00');
    });
    expect(form.current.hasEndDay).toBe(true);
    expect(form.current.endsNextDay).toBe(false);
    expect(form.current.endDate).toBe('2030-05-12');

    await act(() => form.current.handleSave());

    expect(addReservation).toHaveBeenCalledWith(
      expect.objectContaining({
        date: '2030-05-10',
        endDate: '2030-05-12',
        startTime: '22:00',
        endTime: '10:00',
      }),
      'Me',
      'house-1'
    );
  });

  it('shows the next morning as the end day of an overnight slot', () => {
    const form = renderForm();
    act(() => {
      form.current.setDate('2030-05-10');
      form.current.setStartTime('22:00');
      form.current.setEndTime('08:00');
    });
    expect(form.current.endDate).toBe('2030-05-11');
  });

  it('saves whole days with no times', async () => {
    const form = renderForm();
    act(() => {
      form.current.setDate('2030-05-10');
      form.current.setEndDate('2030-05-13');
    });

    await act(() => form.current.handleSave());

    expect(addReservation).toHaveBeenCalledWith(
      expect.objectContaining({ date: '2030-05-10', endDate: '2030-05-13' }),
      'Me',
      'house-1'
    );
  });

  it('allows the same time on a later end day', async () => {
    const form = renderForm();
    act(() => {
      form.current.setDate('2030-05-10');
      form.current.setEndDate('2030-05-11');
      form.current.setStartTime('09:00');
      form.current.setEndTime('09:00');
    });

    await act(() => form.current.handleSave());

    expect(addReservation).toHaveBeenCalled();
  });

  it('refuses a booking longer than two weeks', async () => {
    const form = renderForm();
    act(() => {
      form.current.setDate('2030-05-10');
      form.current.setEndDate('2030-05-30');
    });

    await act(() => form.current.handleSave());

    expect(form.current.error).toBe('parking.error_too_long');
    expect(addReservation).not.toHaveBeenCalled();
  });

  it('refuses an end day before the start day', async () => {
    const form = renderForm();
    act(() => {
      form.current.setDate('2030-05-10');
      form.current.setEndDate('2030-05-08');
    });

    await act(() => form.current.handleSave());

    expect(form.current.error).toBe('parking.error_end_before_start');
    expect(addReservation).not.toHaveBeenCalled();
  });

  it('shows a picked end day that is before the start day', () => {
    const form = renderForm();
    act(() => {
      form.current.setDate('2030-05-10');
      form.current.setEndDate('2030-05-08');
    });
    expect(form.current.endDate).toBe('2030-05-08');
  });

  it('drops an end day that falls before a new start day', () => {
    const form = renderForm();
    act(() => {
      form.current.setDate('2030-05-10');
      form.current.setEndDate('2030-05-12');
    });
    act(() => form.current.setDate('2030-05-15'));
    expect(form.current.hasEndDay).toBe(false);
    expect(form.current.endDate).toBe('2030-05-15');
  });

  it('refuses the same start and end time', async () => {
    const form = renderForm();
    act(() => {
      form.current.setStartTime('09:00');
      form.current.setEndTime('09:00');
    });

    await act(() => form.current.handleSave());

    expect(form.current.error).toBe('parking.error_same_times');
    expect(addReservation).not.toHaveBeenCalled();
  });
});
