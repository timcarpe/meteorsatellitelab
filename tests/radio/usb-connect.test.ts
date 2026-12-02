import { describe, expect, test, vi } from 'vitest';
import {
  classifyUsbError,
  isUsbError,
  openRtlDevice,
  UsbSetupError,
} from '@meteor/radio/usb-connect';
import { StationError } from '@meteor/core/errors';

const domError = (name: string, message: string) => new DOMException(message, name);
/** The library's wrapper around a failed claimInterface(0). */
const claimFailure = (cause: unknown) =>
  Object.assign(
    new Error(
      'Could not connect to the RTL-SDR stick. Are you using it in another application?',
    ),
    { name: 'RadioError', cause },
  );

/** A WebUSB device whose behaviour each test overrides. */
function fakeDevice(overrides: Partial<Record<string, unknown>> = {}) {
  const device = {
    opened: false,
    configuration: null as unknown,
    open: vi.fn(async () => {
      device.opened = true;
    }),
    selectConfiguration: vi.fn(async () => {
      device.configuration = { configurationValue: 1 };
    }),
    claimInterface: vi.fn(async () => {}),
    releaseInterface: vi.fn(async () => {}),
    close: vi.fn(async () => {
      device.opened = false;
    }),
    controlTransferOut: vi.fn(async () => ({ status: 'stall', bytesWritten: 0 })),
    controlTransferIn: vi.fn(async () => ({ status: 'stall' })),
    ...overrides,
  };
  return device;
}
const usbWith = (device: unknown) =>
  ({ requestDevice: vi.fn(async () => device) }) as unknown as USB;

describe('Opening the receiver', () => {
  test('selects a configuration, and closes the device when Windows refuses the claim', async () => {
    // Arrange: WinUSB on the wrong interface makes claimInterface(0) fail.
    const device = fakeDevice({
      claimInterface: vi.fn(async () => {
        throw domError('NetworkError', 'Unable to claim interface.');
      }),
    });
    // Act
    const error = await openRtlDevice(usbWith(device), true).catch((e) => e);
    // Assert
    expect(device.selectConfiguration).toHaveBeenCalledWith(1);
    expect(device.close).toHaveBeenCalledOnce();
    expect(device.opened).toBe(false);
    expect(error).toBeInstanceOf(UsbSetupError);
    expect(error.stage).toBe('claim');
    expect(error.driverHelp).toBe(true);
    expect(error.message).toContain('Bulk-In, Interface (Interface 0)');
    expect(error.message).toContain(
      'Browser reported: NetworkError: Unable to claim interface.',
    );
  });
  test('explains a missing WinUSB driver when Windows denies access', async () => {
    // Arrange
    const device = fakeDevice({
      open: vi.fn(async () => {
        throw domError('SecurityError', 'Access denied.');
      }),
    });
    // Act
    const error = await openRtlDevice(usbWith(device), true).catch((e) => e);
    // Assert
    expect(error.stage).toBe('open');
    expect(error.driverHelp).toBe(true);
    expect(error.message).toContain('WinUSB driver is probably missing');
    expect(error.message).toContain('SecurityError: Access denied.');
  });
  test('reports setup failures and releases the device when the radio stops answering', async () => {
    // Arrange: the claim succeeds but every control transfer stalls.
    const device = fakeDevice({ configuration: { configurationValue: 1 } });
    // Act
    const error = await openRtlDevice(usbWith(device), false).catch((e) => e);
    // Assert
    expect(device.selectConfiguration).not.toHaveBeenCalled();
    expect(device.releaseInterface).toHaveBeenCalledWith(0);
    expect(device.close).toHaveBeenCalledOnce();
    expect(error.stage).toBe('setup');
    expect(error.message).toContain('stopped answering during setup');
    expect(error.message).not.toContain('Zadig');
  });
  test('treats a closed chooser as no receiver selected', async () => {
    // Arrange
    const usb = {
      requestDevice: vi.fn(async () => {
        throw domError('NotFoundError', 'No device selected.');
      }),
    } as unknown as USB;
    // Act / Assert
    await expect(openRtlDevice(usb, true)).rejects.toThrow('No receiver selected');
  });
});

describe('USB error advice', () => {
  test('does not mistake a later NotFoundError for a cancelled chooser', () => {
    // Act
    const error = classifyUsbError(
      claimFailure(
        domError('NotFoundError', 'The interface number provided is not supported.'),
      ),
      'claim',
      true,
    ) as UsbSetupError;
    // Assert
    expect(error.message).not.toContain('No receiver selected');
    expect(error.driverHelp).toBe(true);
  });
  test('gives Mac and Linux users advice without Windows driver steps', () => {
    // Act
    const error = classifyUsbError(
      claimFailure(domError('NetworkError', 'Unable to claim interface.')),
      'claim',
      false,
    ) as UsbSetupError;
    // Assert
    expect(error.message).toContain('The receiver is busy');
    expect(error.message).not.toContain('Zadig');
    expect(error.driverHelp).toBe(false);
  });
  test('points Windows users to USB power saving when streaming drops', () => {
    // Act
    const error = classifyUsbError(
      domError('NetworkError', 'A transfer error has occurred.'),
      'stream',
      true,
    );
    // Assert
    expect(error.message).toContain('USB selective suspend');
  });
  test('leaves station errors and unrelated failures alone', () => {
    // Arrange
    const station = new StationError('Stop the current reception first.');
    // Act / Assert
    expect(classifyUsbError(station, 'setup', true)).toBe(station);
    expect(isUsbError(station)).toBe(false);
    expect(isUsbError(new Error('Worker crashed'))).toBe(false);
    expect(isUsbError(domError('NetworkError', 'A transfer error has occurred.'))).toBe(
      true,
    );
  });
});
