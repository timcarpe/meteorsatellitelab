/** Open the RTL-SDR over WebUSB and turn USB failures into steps a student can follow. */
import { RTL2832U, type RtlDevice } from '@jtarrio/webrtlsdr/rtlsdr.js';
import { StationError, errorMessage } from '@meteor/core/errors';

/** RTL2832U receivers, including the RTL-SDR Blog V3 (the IDs Web RTL-SDR accepts). */
export const RTL_FILTERS: USBDeviceFilter[] = [
  { vendorId: 0x0bda, productId: 0x2832 },
  { vendorId: 0x0bda, productId: 0x2838 },
];

/** Where in the connection a USB failure happened. */
export type UsbStage = 'select' | 'open' | 'claim' | 'setup' | 'stream';

/** A USB problem: what to do, what the browser reported, and whether driver help applies. */
export class UsbSetupError extends StationError {
  public constructor(
    advice: string,
    public readonly stage: UsbStage,
    public readonly details: string,
    public readonly driverHelp: boolean,
  ) {
    super(details ? `${advice} (Browser reported: ${details})` : advice);
  }
}

export function isWindows(): boolean {
  const platform = (navigator as Navigator & { userAgentData?: { platform?: string } })
    .userAgentData?.platform;
  return platform === 'Windows' || /Windows/i.test(navigator.userAgent ?? '');
}

/** The innermost error the browser raised, as "Name: message". */
function browserReport(error: unknown): string {
  let current: unknown = error;
  for (let depth = 0; depth < 5; depth++) {
    const cause = (current as { cause?: unknown } | null)?.cause;
    if (cause === undefined || cause === null) break;
    current = cause;
  }
  if (!(current instanceof Error)) return String(current);
  return current.name && current.name !== 'Error'
    ? `${current.name}: ${current.message}`
    : current.message;
}

/** Every message in an error's cause chain, outermost first. */
function chainText(error: unknown): string {
  const parts: string[] = [];
  let current: unknown = error;
  for (let depth = 0; depth < 5 && current; depth++) {
    parts.push(errorMessage(current));
    current = (current as { cause?: unknown }).cause;
  }
  return parts.join(' | ');
}

/** Errors that come from WebUSB or the RTL-SDR library rather than the station itself. */
export function isUsbError(error: unknown): boolean {
  if (error instanceof StationError) return false;
  const name = error instanceof Error ? error.name : '';
  return (
    [
      'NotFoundError',
      'SecurityError',
      'NetworkError',
      'InvalidStateError',
      'AbortError',
    ].includes(name) ||
    /RadioError|USB|RTL-SDR|claim|transfer/i.test(`${name} ${errorMessage(error)}`)
  );
}

const ZADIG =
  'In Zadig choose Options → List All Devices, select “Bulk-In, Interface (Interface 0)”, install WinUSB, then unplug and replug the V3 and reload this page. Steps are under “Open a recording or get USB help”.';

/** Advice for a USB failure at a given stage. Windows failures point to the WinUSB steps. */
export function classifyUsbError(
  error: unknown,
  stage: UsbStage,
  windows: boolean,
): StationError {
  if (error instanceof StationError) return error;
  const report = browserReport(error);
  const text = `${errorMessage(error)} ${report}`;
  // Only the chooser stage means "nothing selected": a later NotFoundError on Windows
  // can be an interface the driver does not expose.
  if (stage === 'select')
    return /NotFoundError|No device selected|cancel/i.test(text)
      ? new StationError('No receiver selected. Connect the V3 and try again.')
      : new UsbSetupError(
          'The browser could not show the USB device list. Use Chrome or Edge, then try again.',
          'select',
          report,
          false,
        );
  if (stage === 'open' || /SecurityError|Access denied/i.test(text))
    return windows
      ? new UsbSetupError(
          `Windows is not letting the browser use the receiver. The WinUSB driver is probably missing. ${ZADIG}`,
          'open',
          report,
          true,
        )
      : new UsbSetupError(
          'The receiver could not be opened. Close other SDR apps, unplug and replug the V3, then reload this page.',
          'open',
          report,
          false,
        );
  if (stage === 'claim')
    return windows
      ? new UsbSetupError(
          `The receiver is connected, but Windows will not hand it to the browser. Close any other SDR app (SDR#, SDR++, HDSDR). If none is open, WinUSB is probably on the wrong part of the V3. ${ZADIG}`,
          'claim',
          report,
          true,
        )
      : new UsbSetupError(
          'The receiver is busy. Close any other SDR app, unplug and replug the V3, then reload this page.',
          'claim',
          report,
          false,
        );
  if (stage === 'stream')
    return new UsbSetupError(
      `The USB connection dropped during reception. Check the cable and adapter and plug the V3 straight into the laptop.${windows ? ' On Windows, turn off “USB selective suspend” in Power Options so the port is not switched off to save power.' : ''}`,
      'stream',
      report,
      false,
    );
  return new UsbSetupError(
    `The receiver stopped answering during setup. Unplug it, plug it straight into the laptop (not through a hub), reload this page and try again.${windows ? ' If this repeats on Windows, reinstall WinUSB for Interface 0 with Zadig.' : ''}`,
    'setup',
    report,
    windows,
  );
}

async function release(device: USBDevice): Promise<void> {
  try {
    await device.releaseInterface(0);
  } catch {
    /* Not claimed, or already gone. */
  }
  try {
    if (device.opened) await device.close();
  } catch {
    /* Already closed or unplugged. */
  }
}

/**
 * Ask the student to choose the receiver, open it, and initialise it. A failed start
 * always closes the device, so pressing Start again does not find it still held.
 */
export async function openRtlDevice(
  usb: USB = navigator.usb,
  windows = isWindows(),
): Promise<RtlDevice> {
  let device: USBDevice;
  try {
    device = await usb.requestDevice({ filters: RTL_FILTERS });
  } catch (error) {
    throw classifyUsbError(error, 'select', windows);
  }
  let stage: UsbStage = 'open';
  try {
    if (!device.opened) await device.open();
    stage = 'claim';
    // Claiming an interface needs a selected configuration; select it when absent.
    if (device.configuration === null) await device.selectConfiguration(1);
    // Claims interface 0, then sends the demodulator setup commands.
    return await RTL2832U.open(device);
  } catch (error) {
    await release(device);
    // Register and tuner commands fail after a successful claim; report those as setup.
    const setup = /(set|get)Reg failed|USB (read|write) failed|tuner/i.test(
      chainText(error),
    );
    throw classifyUsbError(error, setup ? 'setup' : stage, windows);
  }
}
