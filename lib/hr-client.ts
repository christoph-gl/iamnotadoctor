export const HEART_RATE_SERVICE = 0x180d;
export const HEART_RATE_MEASUREMENT = 0x2a37;
const BATTERY_SERVICE = 0x180f;
const DEVICE_INFORMATION_SERVICE = 0x180a;

// Many HR sources don't put the Heart Rate service UUID in their advertisement
// (watch broadcast modes such as Amazfit "Heart rate push", some straps), so a
// service-only filter hides them from the picker. Name prefixes catch the common
// ones; the Heart Rate service is still verified after connecting.
const HR_NAME_PREFIXES = [
  "Amazfit",
  "Zepp",
  "Helio",
  "Balance",
  "Cheetah",
  "T-Rex",
  "GTR",
  "GTS",
  "Falcon",
  "HRM",
  "Polar",
  "TICKR",
  "Wahoo",
  "Garmin",
  "Forerunner",
  "Fenix",
  "Suunto",
  "COROS",
  "COOSPO",
  "CooSpo",
  "Magene",
  "XOSS",
  "iGPSPORT",
  "Decathlon",
  "Kalenji",
  "Kiprun",
  "Whoop",
  "WHOOP",
  "Scosche",
  "Rhythm",
  "Moofit",
];

const OPTIONAL_SERVICES = [HEART_RATE_SERVICE, BATTERY_SERVICE, DEVICE_INFORMATION_SERVICE];

const GATT_CONNECT_ATTEMPTS = 3;
// Backoff for automatic reconnects after an unexpected drop (ms). After the last
// step we give up and report "disconnected".
const RECONNECT_DELAYS_MS = [1000, 2000, 3000, 5000, 8000, 10000, 15000, 15000, 15000, 15000];

export type HeartRateConnectionStatus = "connected" | "reconnecting" | "disconnected";

export type HeartRateConnectOptions = {
  // Show every nearby Bluetooth device in the picker instead of filtering.
  showAllDevices?: boolean;
};

export class HeartRateCancelledError extends Error {
  constructor() {
    super("No heart rate device was selected.");
    this.name = "HeartRateCancelledError";
  }
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export class HeartRateClient {
  private device?: BluetoothDevice;
  private measurement?: BluetoothRemoteGATTCharacteristic;
  private onHeartRate?: (bpm: number) => void;
  private onStatus?: (status: HeartRateConnectionStatus) => void;
  private userDisconnected = false;
  private reconnecting = false;

  get isConnected() {
    return this.device?.gatt?.connected ?? false;
  }

  get deviceName() {
    return this.device?.name;
  }

  get deviceId() {
    return this.device?.id;
  }

  async connect(
    onHeartRate: (bpm: number) => void,
    onStatus?: (status: HeartRateConnectionStatus) => void,
    options: HeartRateConnectOptions = {}
  ) {
    if (!navigator.bluetooth) {
      throw new Error("Web Bluetooth is not supported in this browser. Use Chrome or Edge on desktop or Android.");
    }

    let device: BluetoothDevice;
    try {
      device = await navigator.bluetooth.requestDevice(
        options.showAllDevices
          ? { acceptAllDevices: true, optionalServices: OPTIONAL_SERVICES }
          : {
              filters: [
                { services: [HEART_RATE_SERVICE] },
                ...HR_NAME_PREFIXES.map((namePrefix) => ({ namePrefix })),
              ],
              optionalServices: OPTIONAL_SERVICES,
            }
      );
    } catch (error) {
      if (error instanceof DOMException && error.name === "NotFoundError") {
        // Picker closed without a choice (or nothing was found).
        throw new HeartRateCancelledError();
      }
      throw error;
    }

    // Drop the previous device's listener before switching devices.
    this.detachDevice();

    this.device = device;
    this.onHeartRate = onHeartRate;
    this.onStatus = onStatus;
    this.userDisconnected = false;
    device.addEventListener("gattserverdisconnected", this.handleDisconnected);

    try {
      await this.setupGatt();
    } catch (error) {
      this.userDisconnected = true;
      device.gatt?.disconnect();
      this.detachDevice();
      throw error;
    }
    this.onStatus?.("connected");
  }

  async disconnect() {
    this.userDisconnected = true;
    const device = this.device;
    if (device?.gatt?.connected) {
      device.gatt.disconnect();
    } else {
      this.detachDevice();
      this.onStatus?.("disconnected");
    }
  }

  private detachDevice() {
    this.device?.removeEventListener("gattserverdisconnected", this.handleDisconnected);
    this.measurement?.removeEventListener("characteristicvaluechanged", this.handleMeasurement);
    this.measurement = undefined;
    this.device = undefined;
  }

  private async setupGatt() {
    const device = this.device;
    if (!device?.gatt) throw new Error("Selected device does not support GATT connections.");

    let server: BluetoothRemoteGATTServer | undefined;
    let lastError: unknown;
    // The first GATT connect often fails right after the picker (Windows/Android
    // report "GATT operation failed for unknown reason"); retrying usually works.
    for (let attempt = 1; attempt <= GATT_CONNECT_ATTEMPTS; attempt++) {
      try {
        server = await device.gatt.connect();
        break;
      } catch (error) {
        lastError = error;
        if (attempt < GATT_CONNECT_ATTEMPTS) await sleep(500 * attempt);
      }
    }
    if (!server) {
      throw new Error(
        `Could not connect to "${device.name || "Unknown device"}". If it is paired with your watch, phone or another app, disconnect it there and try again. (${
          lastError instanceof Error ? lastError.message : String(lastError)
        })`
      );
    }

    let service: BluetoothRemoteGATTService;
    try {
      service = await server.getPrimaryService(HEART_RATE_SERVICE);
    } catch {
      throw new Error(
        `"${device.name || "Unknown device"}" does not expose the Heart Rate service. On a watch, start its heart rate broadcast first; otherwise choose your HR strap.`
      );
    }

    this.measurement?.removeEventListener("characteristicvaluechanged", this.handleMeasurement);
    this.measurement = await service.getCharacteristic(HEART_RATE_MEASUREMENT);
    // Listen before starting notifications so the first value is not lost.
    this.measurement.addEventListener("characteristicvaluechanged", this.handleMeasurement);
    await this.measurement.startNotifications();
  }

  private handleMeasurement = (event: Event) => {
    const value = (event.target as BluetoothRemoteGATTCharacteristic).value;
    if (!value || value.byteLength < 2) return;
    const bpm = parseHeartRate(value);
    if (bpm > 0) this.onHeartRate?.(bpm);
  };

  private handleDisconnected = () => {
    console.log("HRM disconnected");
    if (this.userDisconnected || !this.device) {
      this.detachDevice();
      this.onStatus?.("disconnected");
      return;
    }
    void this.reconnect();
  };

  // Straps drop out when they lose skin contact or range; watches drop when the
  // screen times out. Reconnect to the same device without reopening the picker.
  private async reconnect() {
    if (this.reconnecting) return;
    this.reconnecting = true;
    this.onStatus?.("reconnecting");
    try {
      for (const delay of RECONNECT_DELAYS_MS) {
        await sleep(delay);
        if (this.userDisconnected || !this.device) break;
        try {
          await this.setupGatt();
          console.log("HRM reconnected");
          this.onStatus?.("connected");
          return;
        } catch (error) {
          console.warn("HRM reconnect failed", error);
        }
      }
      this.detachDevice();
      this.onStatus?.("disconnected");
    } finally {
      this.reconnecting = false;
    }
  }
}

export function parseHeartRate(value: DataView): number {
  const flags = value.getUint8(0);
  if (flags & 0x01) {
    return value.byteLength >= 3 ? value.getUint16(1, true) : 0;
  }
  return value.getUint8(1);
}
