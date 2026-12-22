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
