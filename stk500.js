export const ATMEGA328P_SIGNATURE = Object.freeze([0x1e, 0x95, 0x0f]);
export const PAGE_SIZE = 128;
export const NANO_MAX_FLASH = 30720; // 0x7800 usable bytes (32 KB - 2 KB boot area)

const STK_OK = 0x10;
const STK_INSYNC = 0x14;
const CRC_EOP = 0x20;

const STK_GET_SYNC = 0x30;
const STK_GET_PARAMETER = 0x41;
const STK_ENTER_PROGMODE = 0x50;
const STK_LEAVE_PROGMODE = 0x51;
const STK_LOAD_ADDRESS = 0x55;
const STK_PROG_PAGE = 0x64;
const STK_READ_PAGE = 0x74;
const STK_READ_SIGN = 0x75;

const PARM_SW_MAJOR = 0x81;
const PARM_SW_MINOR = 0x82;

const MEMTYPE_FLASH = 0x46; // 'F'

function hexByte(value) {
  return value.toString(16).toUpperCase().padStart(2, '0');
}

function hexAddr(value) {
  return '0x' + value.toString(16).toUpperCase().padStart(4, '0');
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Parses an Intel HEX string into sorted 128-byte flash pages.
 * Every page touched by a data record (00) is included even if all bytes are 0xFF.
 */
export function parseIntelHex(hexText) {
  if (typeof hexText !== 'string') {
    throw new Error('Firmware data must be text.');
  }

  const lines = hexText.split(/\r?\n/);
  const pageMap = new Map();
  let baseAddress = 0;
  let totalBytes = 0;
  let maxAddress = 0;
  let sawEof = false;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i].trim();
    if (line.length === 0) {
      continue;
    }

    const lineNum = i + 1;
    if (sawEof) {
      throw new Error(`Unexpected data after EOF record on line ${lineNum}.`);
    }

    if (!line.startsWith(':')) {
      throw new Error(`Invalid Intel HEX line ${lineNum}: missing leading ':'.`);
    }

    const body = line.slice(1);
    if (body.length < 10 || body.length % 2 !== 0 || !/^[0-9a-fA-F]+$/.test(body)) {
      throw new Error(`Invalid Intel HEX format on line ${lineNum}.`);
    }

    const bytes = new Uint8Array(body.length / 2);
    let checksum = 0;
    for (let j = 0; j < bytes.length; j += 1) {
      const value = parseInt(body.slice(j * 2, j * 2 + 2), 16);
      bytes[j] = value;
      checksum = (checksum + value) & 0xff;
    }

    if (checksum !== 0) {
      throw new Error(`Checksum mismatch on Intel HEX line ${lineNum}.`);
    }

    const byteCount = bytes[0];
    if (bytes.length !== byteCount + 5) {
      throw new Error(`Byte count mismatch on Intel HEX line ${lineNum}.`);
    }

    const offset = (bytes[1] << 8) | bytes[2];
    const recordType = bytes[3];

    if (recordType === 0x00) {
      for (let j = 0; j < byteCount; j += 1) {
        const addr = baseAddress + offset + j;
        const pageIndex = Math.floor(addr / PAGE_SIZE);
        const pageOffset = addr % PAGE_SIZE;

        let page = pageMap.get(pageIndex);
        if (!page) {
          page = new Uint8Array(PAGE_SIZE);
          page.fill(0xff);
          pageMap.set(pageIndex, page);
        }

        page[pageOffset] = bytes[4 + j];
        totalBytes += 1;
        if (addr + 1 > maxAddress) {
          maxAddress = addr + 1;
        }
      }
    } else if (recordType === 0x01) {
      if (byteCount !== 0) {
        throw new Error(`Invalid EOF record length on line ${lineNum}.`);
      }
      sawEof = true;
    } else if (recordType === 0x02) {
      if (byteCount !== 2) {
        throw new Error(`Invalid extended segment address record on line ${lineNum}.`);
      }
      baseAddress = (((bytes[4] << 8) | bytes[5]) << 4) >>> 0;
    } else if (recordType === 0x03) {
      // Start segment address — ignored for flat flash image.
    } else if (recordType === 0x04) {
      if (byteCount !== 2) {
        throw new Error(`Invalid extended linear address record on line ${lineNum}.`);
      }
      baseAddress = (((bytes[4] << 8) | bytes[5]) << 16) >>> 0;
    } else if (recordType === 0x05) {
      // Start linear address — ignored for flat flash image.
    } else {
      throw new Error(
        `Unsupported Intel HEX record type 0x${hexByte(recordType)} on line ${lineNum}.`
      );
    }
  }

  if (!sawEof) {
    throw new Error('Invalid Intel HEX file: missing EOF record.');
  }

  if (totalBytes === 0) {
    throw new Error('Firmware file contains no data records.');
  }

  if (maxAddress > NANO_MAX_FLASH) {
    throw new Error(
      `Firmware exceeds Arduino Nano usable flash (${maxAddress} > ${NANO_MAX_FLASH} bytes, ends at ${hexAddr(maxAddress - 1)}). ` +
        'Use the standard .ino.hex file, not .with_bootloader.hex.'
    );
  }

  const pages = Array.from(pageMap.entries())
    .sort((a, b) => a[0] - b[0])
    .map(([pageIndex, data]) => ({
      address: pageIndex * PAGE_SIZE,
      data,
    }));

  return { pages, totalBytes, maxAddress };
}

class SerialTransport {
  constructor(port) {
    this.port = port;
    this._reader = null;
    this._writer = null;
    this._readLoopPromise = null;
    this._chunks = [];
    this._headOffset = 0;
    this._available = 0;
    this._pending = null;
    this._closing = false;
    this._closed = false;
    this._streamError = null;
  }

  start() {
    if (!this.port.readable || !this.port.writable) {
      throw new Error('Serial port is not readable or writable.');
    }
    this._writer = this.port.writable.getWriter();
    this._reader = this.port.readable.getReader();
    this._readLoopPromise = this._readLoop();
  }

  async _readLoop() {
    try {
      while (!this._closing) {
        const { value, done } = await this._reader.read();
        if (done) {
          break;
        }
        if (value && value.byteLength > 0) {
          // Copy defensively so the browser cannot reuse or mutate queued buffers.
          const chunk = new Uint8Array(value);
          this._chunks.push(chunk);
          this._available += chunk.byteLength;
          this._fulfillPending();
        }
      }
    } catch (err) {
      if (!this._closing) {
        this._streamError = err;
      }
    } finally {
      this._closed = true;
      if (this._reader) {
        try {
          this._reader.releaseLock();
        } catch {
          // Ignore release errors during shutdown.
        }
        this._reader = null;
      }
      if (this._pending) {
        const pending = this._pending;
        this._pending = null;
        clearTimeout(pending.timer);
        pending.reject(
          this._streamError || new Error('Serial connection closed unexpectedly.')
        );
      }
    }
  }

  _consume(count) {
    const out = new Uint8Array(count);
    let offset = 0;

    while (offset < count) {
      const head = this._chunks[0];
      const remainingInHead = head.byteLength - this._headOffset;
      const take = Math.min(remainingInHead, count - offset);

      out.set(head.subarray(this._headOffset, this._headOffset + take), offset);
      offset += take;
      this._headOffset += take;
      this._available -= take;

      if (this._headOffset >= head.byteLength) {
        this._chunks.shift();
        this._headOffset = 0;
      }
    }

    return out;
  }

  _fulfillPending() {
    if (!this._pending || this._available < this._pending.count) {
      return;
    }
    const pending = this._pending;
    this._pending = null;
    clearTimeout(pending.timer);
    pending.resolve(this._consume(pending.count));
  }

  flush() {
    this._chunks = [];
    this._headOffset = 0;
    this._available = 0;
  }

  async write(data) {
    if (!this._writer) {
      throw new Error('Serial writer is not open.');
    }
    await this._writer.write(data instanceof Uint8Array ? data : new Uint8Array(data));
  }

  readExact(count, timeoutMs = 1000) {
    if (this._available >= count) {
      return Promise.resolve(this._consume(count));
    }
    if (this._closed) {
      return Promise.reject(
        this._streamError || new Error('Serial connection is closed.')
      );
    }
    if (this._pending) {
      return Promise.reject(new Error('Concurrent serial read is not supported.'));
    }

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this._pending && this._pending.timer === timer) {
          this._pending = null;
        }
        reject(new Error(`Timed out waiting for ${count} byte(s) from bootloader.`));
      }, timeoutMs);

      this._pending = { count, resolve, reject, timer };
    });
  }

  async close() {
    this._closing = true;

    if (this._pending) {
      const pending = this._pending;
      this._pending = null;
      clearTimeout(pending.timer);
      pending.reject(new Error('Serial port closing.'));
    }

    if (this._reader) {
      try {
        await this._reader.cancel();
      } catch {
        // Ignore cancel errors during close.
      }
    }

    if (this._readLoopPromise) {
      try {
        await this._readLoopPromise;
      } catch {
        // Error already handled inside _readLoop.
      }
      this._readLoopPromise = null;
    }

    if (this._writer) {
      try {
        this._writer.releaseLock();
      } catch {
        // Ignore release errors during close.
      }
      this._writer = null;
    }

    if (this.port && (this.port.readable || this.port.writable)) {
      try {
        await this.port.close();
      } catch {
        // Ignore close errors if the device was unplugged.
      }
    }
  }
}

function assertOk(resp, stepName) {
  if (resp.length !== 2 || resp[0] !== STK_INSYNC || resp[1] !== STK_OK) {
    const got = Array.from(resp, hexByte).join(' ');
    throw new Error(`${stepName} failed (expected 14 10, got ${got || 'empty'}).`);
  }
}

/**
 * Flashes an Intel HEX image to an Arduino Nano (ATmega328P) over Web Serial using STK500v1.
 */
export async function flashNano({
  port,
  hexText,
  baudRate = 115200,
  verify = true,
  onLog,
  onProgress,
}) {
  const log = (message) => {
    if (typeof onLog === 'function') {
      onLog(message);
    }
  };
  const progress = (info) => {
    if (typeof onProgress === 'function') {
      onProgress(info);
    }
  };

  const { pages, totalBytes, maxAddress } = parseIntelHex(hexText);
  log(
    `Parsed firmware: ${totalBytes} bytes across ${pages.length} page(s) (end ${hexAddr(maxAddress - 1)}).`
  );

  progress({ phase: 'connect', current: 0, total: 1 });
  if (typeof port.getInfo === 'function') {
    const info = port.getInfo();
    if (info && (info.usbVendorId != null || info.usbProductId != null)) {
      const vid =
        info.usbVendorId != null
          ? info.usbVendorId.toString(16).toUpperCase().padStart(4, '0')
          : '????';
      const pid =
        info.usbProductId != null
          ? info.usbProductId.toString(16).toUpperCase().padStart(4, '0')
          : '????';
      log(`USB device: VID ${vid} PID ${pid}.`);
    }
  }

  log(`Opening serial port at ${baudRate} baud...`);
  await port.open({
    baudRate,
    dataBits: 8,
    stopBits: 1,
    parity: 'none',
    flowControl: 'none',
    bufferSize: 4096,
  });

  const transport = new SerialTransport(port);
  let inProgMode = false;

  const pulseReset = async () => {
    await port.setSignals({ dataTerminalReady: false, requestToSend: false });
    await delay(250);
    await port.setSignals({ dataTerminalReady: true, requestToSend: true });
    await delay(150);
    transport.flush();
  };

  try {
    transport.start();

    log('Resetting board...');
    await pulseReset();

    progress({ phase: 'sync', current: 0, total: 1 });
    let synced = false;
    const maxSyncAttempts = 25;
    let lastUnexpected = null;

    for (let attempt = 1; attempt <= maxSyncAttempts; attempt += 1) {
      if (attempt === 12) {
        log('No response yet, pulsing reset again...');
        await pulseReset();
      }

      transport.flush();
      await transport.write(new Uint8Array([STK_GET_SYNC, CRC_EOP]));

      try {
        const resp = await transport.readExact(2, 120);
        if (resp[0] === STK_INSYNC && resp[1] === STK_OK) {
          // Confirm sync cleanly after dropping any queued duplicate bytes.
          await delay(20);
          transport.flush();
          await transport.write(new Uint8Array([STK_GET_SYNC, CRC_EOP]));
          const confirm = await transport.readExact(2, 300);
          if (confirm[0] === STK_INSYNC && confirm[1] === STK_OK) {
            synced = true;
            break;
          }
          lastUnexpected = Array.from(confirm, hexByte).join(' ');
        } else {
          lastUnexpected = Array.from(resp, hexByte).join(' ');
        }
      } catch {
        // Retry sync until the bootloader responds.
      }

      await delay(50);
    }

    if (!synced) {
      if (lastUnexpected) {
        log(`Last unexpected sync bytes: ${lastUnexpected}`);
      }
      throw new Error(
        `Could not sync with bootloader at ${baudRate} baud. Check the cable, driver, and bootloader setting.`
      );
    }

    log('Bootloader synced.');

    const readParameter = async (param, label) => {
      await transport.write(new Uint8Array([STK_GET_PARAMETER, param, CRC_EOP]));
      const resp = await transport.readExact(3, 1000);
      if (resp[0] !== STK_INSYNC || resp[2] !== STK_OK) {
        const got = Array.from(resp, hexByte).join(' ');
        log(`Unexpected ${label} response: ${got}`);
        throw new Error(`Bootloader parameter read failed (${label}, got ${got}).`);
      }
      return resp[1];
    };

    const swMajor = await readParameter(PARM_SW_MAJOR, 'SW major version');
    const swMinor = await readParameter(PARM_SW_MINOR, 'SW minor version');
    log(`Bootloader version: ${swMajor}.${swMinor}.`);

    await transport.write(new Uint8Array([STK_ENTER_PROGMODE, CRC_EOP]));
    assertOk(await transport.readExact(2, 1000), 'Enter programming mode');
    inProgMode = true;

    await transport.write(new Uint8Array([STK_READ_SIGN, CRC_EOP]));
    const signResp = await transport.readExact(5, 1000);
    if (signResp[0] !== STK_INSYNC || signResp[4] !== STK_OK) {
      const got = Array.from(signResp, hexByte).join(' ');
      throw new Error(`Signature read failed (unexpected response: ${got}).`);
    }

    const signature = [signResp[1], signResp[2], signResp[3]];
    const sigText = signature.map(hexByte).join(' ');
    if (
      signature[0] !== ATMEGA328P_SIGNATURE[0] ||
      signature[1] !== ATMEGA328P_SIGNATURE[1] ||
      signature[2] !== ATMEGA328P_SIGNATURE[2]
    ) {
      throw new Error(
        `Unexpected device signature: ${sigText} (expected ${ATMEGA328P_SIGNATURE.map(hexByte).join(' ')} for ATmega328P).`
      );
    }
    log(`Device signature OK: ${sigText} (ATmega328P).`);

    const loadAddress = async (byteAddress) => {
      const wordAddr = byteAddress >> 1;
      await transport.write(
        new Uint8Array([
          STK_LOAD_ADDRESS,
          wordAddr & 0xff,
          (wordAddr >> 8) & 0xff,
          CRC_EOP,
        ])
      );
      assertOk(
        await transport.readExact(2, 1000),
        `Load address ${hexAddr(byteAddress)}`
      );
    };

    log(`Writing ${pages.length} page(s)...`);
    for (let i = 0; i < pages.length; i += 1) {
      const page = pages[i];
      await loadAddress(page.address);

      const cmd = new Uint8Array(5 + PAGE_SIZE);
      cmd[0] = STK_PROG_PAGE;
      cmd[1] = (PAGE_SIZE >> 8) & 0xff; // big-endian byte length high byte (0x00)
      cmd[2] = PAGE_SIZE & 0xff; // big-endian byte length low byte (0x80)
      cmd[3] = MEMTYPE_FLASH;
      cmd.set(page.data, 4);
      cmd[4 + PAGE_SIZE] = CRC_EOP;

      await transport.write(cmd);
      assertOk(
        await transport.readExact(2, 2000),
        `Write page ${hexAddr(page.address)}`
      );

      progress({ phase: 'write', current: i + 1, total: pages.length });
    }
    log('Write complete.');

    if (verify) {
      log(`Verifying ${pages.length} page(s)...`);
      for (let i = 0; i < pages.length; i += 1) {
        const page = pages[i];
        await loadAddress(page.address);

        await transport.write(
          new Uint8Array([
            STK_READ_PAGE,
            (PAGE_SIZE >> 8) & 0xff,
            PAGE_SIZE & 0xff,
            MEMTYPE_FLASH,
            CRC_EOP,
          ])
        );

        const resp = await transport.readExact(PAGE_SIZE + 2, 2000);
        if (resp[0] !== STK_INSYNC || resp[PAGE_SIZE + 1] !== STK_OK) {
          throw new Error(`Read page ${hexAddr(page.address)} failed during verify.`);
        }

        for (let j = 0; j < PAGE_SIZE; j += 1) {
          if (resp[1 + j] !== page.data[j]) {
            throw new Error(
              `Verification mismatch at ${hexAddr(page.address + j)} ` +
                `(expected 0x${hexByte(page.data[j])}, got 0x${hexByte(resp[1 + j])}).`
            );
          }
        }

        progress({ phase: 'verify', current: i + 1, total: pages.length });
      }
      log('Verification passed.');
    }

    await transport.write(new Uint8Array([STK_LEAVE_PROGMODE, CRC_EOP]));
    assertOk(await transport.readExact(2, 1000), 'Leave programming mode');
    inProgMode = false;

    log('Done. Board restarted.');
    return { totalBytes, pagesWritten: pages.length, verified: verify };
  } finally {
    if (inProgMode) {
      try {
        await transport.write(new Uint8Array([STK_LEAVE_PROGMODE, CRC_EOP]));
        await transport.readExact(2, 250);
      } catch {
        // Best-effort exit before closing the port.
      }
    }
    await transport.close();
  }
}
