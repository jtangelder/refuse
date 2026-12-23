import { DspType, findAmpModel, findCabinetModel, findEffectModel } from '../models';
import {
  AMP_KNOB_INDEX,
  FENDER_VID,
  OFFSETS,
  OPCODES,
  VALUES,
  type MustangDeviceSpec,
} from './constants';
import { PACKET_SIZE } from './packet_builder';
import { ProtocolDecoder, type CommandType } from './protocol_decoder';

export type UsbTrafficDirection = 'in' | 'out';

export interface ByteDiff {
  offset: number;
  prev: number;
  next: number;
}

export interface UsbPacketClassification {
  label: string;
  summary: string;
  isUnknown: boolean;
  decodedType?: CommandType;
}

export interface UsbPacketLogEntry {
  kind: 'packet';
  id: number;
  timestampMs: number;
  relativeMs: number;
  deltaMs: number;
  direction: UsbTrafficDirection;
  raw: Uint8Array;
  label: string;
  summary: string;
  isUnknown: boolean;
  diffVsId?: number;
  diffs: ByteDiff[];
}

export interface UsbNoteLogEntry {
  kind: 'note';
  id: number;
  timestampMs: number;
  relativeMs: number;
  deltaMs: number;
  text: string;
}

export type UsbLogEntry = UsbPacketLogEntry | UsbNoteLogEntry;

export interface UsbLogEffectContext {
  slot: number;
  dspType: DspType;
  modelId: number;
  name: string;
  enabled: boolean;
}

export interface UsbLogSessionContext {
  capturedAtIso: string;
  mode: 'usb' | 'demo' | 'disconnected';
  deviceName: string | null;
  vendorId?: number;
  productId?: number;
  deviceSpec?: MustangDeviceSpec;
  presetSlot: number | null;
  presetName: string | null;
  ampModelId: number;
  ampModelName: string;
  cabinetId: number;
  cabinetName: string;
  effects: UsbLogEffectContext[];
}

const UTF8_DECODER = new TextDecoder('utf-8');

const DSP_TYPE_LABELS: Readonly<Record<number, string>> = {
  [DspType.AMP]: 'AMP',
  [DspType.STOMP]: 'STOMP',
  [DspType.MOD]: 'MOD',
  [DspType.DELAY]: 'DELAY',
  [DspType.REVERB]: 'REVERB',
};

const AMP_KNOB_NAMES_BY_INDEX: Readonly<Record<number, string>> = Object.fromEntries(
  Object.entries(AMP_KNOB_INDEX).map(([name, idx]) => [idx, name]),
);

export function hexByte(value: number): string {
  return (value & 0xff).toString(16).padStart(2, '0');
}

export function hex16(value: number): string {
  return '0x' + (value & 0xffff).toString(16).padStart(4, '0');
}

export function dspTypeLabel(dspType: number): string {
  return DSP_TYPE_LABELS[dspType] ?? `0x${hexByte(dspType)}`;
}

/**
 * Format bytes as space-separated lowercase hex (`1c 03 05 ...`).
 */
export function formatHexBytes(data: Uint8Array, start = 0, end = data.length): string {
  const parts: string[] = [];
  for (let i = start; i < end; i++) {
    parts.push(hexByte(data[i]));
  }
  return parts.join(' ');
}

/**
 * Find the index of the last non-zero byte in `data` (-1 if all zero).
 */
export function lastNonZeroIndex(data: Uint8Array): number {
  for (let i = data.length - 1; i >= 0; i--) {
    if (data[i] !== 0) return i;
  }
  return -1;
}

/**
 * Lossless compact hex representation: emits bytes up to the last non-zero byte
 * (aligned to at least 8 bytes) and explicitly notes the trailing zero count and total length.
 */
export function formatCompactHex(data: Uint8Array): string {
  const lastNz = lastNonZeroIndex(data);
  if (lastNz === -1) {
    return `[0..${data.length - 1}] all 0x00 (len=${data.length})`;
  }
  const end = Math.min(data.length, Math.max(8, lastNz + 1));
  const hex = formatHexBytes(data, 0, end);
  if (end >= data.length) {
    return `[0..${data.length - 1}] ${hex}`;
  }
  return `[0..${end - 1}] ${hex} (rest 0x00, len=${data.length})`;
}

/**
 * Multi-line 16-bytes-per-row hex + ASCII dump with byte offsets for inspecting full packets.
 */
export function formatFullHexDump(data: Uint8Array): string {
  const lines: string[] = [];
  for (let row = 0; row < data.length; row += 16) {
    const end = Math.min(row + 16, data.length);
    const hexParts: string[] = [];
    let ascii = '';
    for (let i = row; i < end; i++) {
      const b = data[i];
      hexParts.push(hexByte(b));
      ascii += b >= 0x20 && b <= 0x7e ? String.fromCharCode(b) : '.';
    }
    const left = hexParts.slice(0, 8).join(' ').padEnd(23, ' ');
    const right = hexParts.slice(8).join(' ').padEnd(23, ' ');
    const offsetStr = row.toString(10).padStart(2, '0');
    lines.push(`${offsetStr} (0x${hexByte(row)}): ${left}  ${right}  |${ascii}|`);
  }
  return lines.join('\n');
}

/**
 * Compute byte-level differences between two packets.
 */
export function computeByteDiff(prev: Uint8Array, next: Uint8Array): ByteDiff[] {
  const diffs: ByteDiff[] = [];
  const len = Math.max(prev.length, next.length);
  for (let i = 0; i < len; i++) {
    const a = prev[i] ?? 0;
    const b = next[i] ?? 0;
    if (a !== b) {
      diffs.push({ offset: i, prev: a, next: b });
    }
  }
  return diffs;
}

export function formatByteDiffs(diffs: readonly ByteDiff[]): string {
  return diffs.map(d => `[${d.offset}] 0x${hexByte(d.prev)}->0x${hexByte(d.next)}`).join(', ');
}

/**
 * Parse a user-entered hex byte string (e.g. "0a 01 01 01 01" or "0x0a, 0x01")
 * into a 64-byte Mustang HID packet (zero-padded).
 */
export function parseHexPacket(input: string): Uint8Array | { error: string } {
  const trimmed = input.trim();
  if (!trimmed) {
    return { error: 'Enter at least one hex byte (e.g. 0a 01 01 01 01).' };
  }
  const tokens = trimmed.split(/[\s,]+/).filter(Boolean);
  if (tokens.length > PACKET_SIZE) {
    return { error: `Packet cannot exceed ${PACKET_SIZE} bytes (got ${tokens.length}).` };
  }

  const packet = new Uint8Array(PACKET_SIZE);
  for (let i = 0; i < tokens.length; i++) {
    const clean = tokens[i].replace(/^0x/i, '');
    if (!/^[0-9a-fA-F]{1,2}$/.test(clean)) {
      return { error: `Invalid hex byte "${tokens[i]}" at position ${i}.` };
    }
    packet[i] = parseInt(clean, 16);
  }
  return packet;
}

function decodeNullTerminatedUtf8(bytes: Uint8Array): string {
  const nullIdx = bytes.indexOf(0);
  const slice = nullIdx !== -1 ? bytes.slice(0, nullIdx) : bytes;
  return UTF8_DECODER.decode(slice);
}

/**
 * Classify either an outgoing (Host -> Amp) or incoming (Amp -> Host) USB HID packet
 * into a concise label and human/LLM-readable summary.
 */
export function classifyPacket(direction: UsbTrafficDirection, data: Uint8Array): UsbPacketClassification {
  if (data.length < 2) {
    return {
      label: 'UNKNOWN',
      summary: `Short packet (len=${data.length})`,
      isUnknown: true,
    };
  }

  if (direction === 'out') {
    return classifyOutgoingPacket(data);
  }
  return classifyIncomingPacket(data);
}

function classifyOutgoingPacket(data: Uint8Array): UsbPacketClassification {
  const b0 = data[0];
  const b1 = data[1];
  const b2 = data[2] ?? 0;

  if (b0 === OPCODES.HANDSHAKE_1_BYTE1 && b1 === OPCODES.HANDSHAKE_1_BYTE2) {
    return { label: 'HANDSHAKE_1', summary: 'Init handshake step 1 (0x00 0xc3)', isUnknown: false };
  }
  if (b0 === OPCODES.HANDSHAKE_2_BYTE1 && (b1 === OPCODES.HANDSHAKE_2_BYTE2_V1 || b1 === OPCODES.HANDSHAKE_2_BYTE2_V2)) {
    return { label: 'HANDSHAKE_2', summary: `Init handshake step 2 (sub=0x${hexByte(b1)})`, isUnknown: false };
  }
  if (b0 === OPCODES.REQUEST_STATE && b1 === OPCODES.REQUEST_STATE_BYTE2) {
    return { label: 'REQUEST_STATE', summary: 'Request full preset & DSP dump', isUnknown: false };
  }
  if (b0 === OPCODES.REQUEST_BYPASS && b1 === OPCODES.REQUEST_BYPASS_BYTE2) {
    return { label: 'REQUEST_BYPASS', summary: 'Request bypass states', isUnknown: false };
  }
  if (b0 === OPCODES.BYPASS_PACKET && b1 === OPCODES.BYPASS_SET) {
    const family = b2;
    const enabled = data[3] === VALUES.ENABLED;
    const slot = data[4] ?? 0;
    return {
      label: 'BYPASS_SET',
      summary: `slot=${slot} ${enabled ? 'ON' : 'BYPASSED'} (family=0x${hexByte(family)})`,
      isUnknown: false,
    };
  }
  if (b0 === OPCODES.DATA_PACKET && b1 === OPCODES.DATA_WRITE) {
    if (b2 === 0x00) {
      return { label: 'APPLY_CHANGE', summary: 'Commit DSP changes', isUnknown: false };
    }
    if (b2 === DspType.AMP && data.length >= OFFSETS.KNOB_END) {
      const modelId = (data[OFFSETS.MODEL_ID_MSB] << 8) | data[OFFSETS.MODEL_ID_LSB];
      const cabId = data[OFFSETS.CABINET_ID];
      const ampName = findAmpModel(modelId)?.name ?? 'Unknown Amp';
      const cabName = findCabinetModel(cabId)?.name ?? `Cab 0x${hexByte(cabId)}`;
      return {
        label: 'DSP_WRITE',
        summary: `AMP ${ampName} (${hex16(modelId)}), cab=${cabName} (${cabId})`,
        isUnknown: false,
      };
    }
    if (b2 >= DspType.STOMP && b2 <= DspType.REVERB && data.length >= OFFSETS.KNOB_END) {
      const modelId = (data[OFFSETS.MODEL_ID_MSB] << 8) | data[OFFSETS.MODEL_ID_LSB];
      const slot = data[OFFSETS.SLOT_INDEX];
      const enabled = data[OFFSETS.BYPASS] !== VALUES.BYPASSED;
      if (modelId === 0) {
        return {
          label: 'DSP_CLEAR',
          summary: `${dspTypeLabel(b2)} slot=${slot} CLEAR`,
          isUnknown: false,
        };
      }
      const fxName = findEffectModel(modelId)?.name ?? 'Unknown Effect';
      return {
        label: 'DSP_WRITE',
        summary: `${dspTypeLabel(b2)} slot=${slot} ${fxName} (${hex16(modelId)}) ${enabled ? 'ON' : 'BYPASSED'}`,
        isUnknown: false,
      };
    }
  }
  if (b0 === OPCODES.DATA_PACKET && b1 === OPCODES.DATA_READ) {
    const slot = data[OFFSETS.PRESET_SLOT] ?? 0;
    if (b2 === 0x01) {
      return { label: 'LOAD_PRESET', summary: `Load preset slot=${slot}`, isUnknown: false };
    }
    if (b2 === 0x03) {
      const name = decodeNullTerminatedUtf8(data.slice(OFFSETS.PRESET_NAME, OFFSETS.PRESET_NAME + 32));
      return { label: 'SAVE_PRESET', summary: `Save preset slot=${slot} "${name}"`, isUnknown: false };
    }
  }

  return {
    label: 'UNKNOWN',
    summary: `Unrecognized OUT: 0x${hexByte(b0)} 0x${hexByte(b1)} 0x${hexByte(b2)} 0x${hexByte(data[3] ?? 0)}`,
    isUnknown: true,
  };
}

function classifyIncomingPacket(data: Uint8Array): UsbPacketClassification {
  const cmd = ProtocolDecoder.decode(data);

  switch (cmd.type) {
    case 'KNOB_CHANGE': {
      const dsp = dspTypeLabel(cmd.dspType);
      const knobName = cmd.dspType === DspType.AMP ? AMP_KNOB_NAMES_BY_INDEX[cmd.knobIndex] : undefined;
      const knobLabel = knobName ? `knob#${cmd.knobIndex} (${knobName})` : `knob#${cmd.knobIndex}`;
      const slotPart = cmd.dspType === DspType.AMP ? '' : ` slot=${cmd.slot}`;
      return {
        label: 'KNOB_CHANGE',
        summary: `${dsp}${slotPart} ${knobLabel} = ${cmd.value} (0x${hexByte(cmd.value)})`,
        isUnknown: false,
        decodedType: cmd.type,
      };
    }
    case 'AMP_UPDATE': {
      const ampName = findAmpModel(cmd.modelId)?.name ?? 'Unknown Amp';
      const cabName = findCabinetModel(cmd.cabinetId)?.name ?? `Cab 0x${hexByte(cmd.cabinetId)}`;
      const presetPart = cmd.presetSlot !== undefined ? ` preset=${cmd.presetSlot}` : '';
      return {
        label: 'AMP_UPDATE',
        summary: `${ampName} (${hex16(cmd.modelId)}), cab=${cabName} (${cmd.cabinetId})${presetPart}`,
        isUnknown: false,
        decodedType: cmd.type,
      };
    }
    case 'EFFECT_UPDATE': {
      const dsp = dspTypeLabel(cmd.dspType);
      if (cmd.modelId === 0) {
        return {
          label: 'EFFECT_UPDATE',
          summary: `${dsp} slot=${cmd.slot} CLEAR`,
          isUnknown: false,
          decodedType: cmd.type,
        };
      }
      const fxName = findEffectModel(cmd.modelId)?.name ?? 'Unknown Effect';
      return {
        label: 'EFFECT_UPDATE',
        summary: `${dsp} slot=${cmd.slot} ${fxName} (${hex16(cmd.modelId)}) ${cmd.enabled ? 'ON' : 'BYPASSED'}`,
        isUnknown: false,
        decodedType: cmd.type,
      };
    }
    case 'BYPASS_STATE':
      return {
        label: 'BYPASS_STATE',
        summary: `slot=${cmd.slot} ${cmd.enabled ? 'ON' : 'BYPASSED'}`,
        isUnknown: false,
        decodedType: cmd.type,
      };
    case 'PRESET_INFO':
      return {
        label: 'PRESET_INFO',
        summary: `slot=${cmd.slot} "${cmd.name}"`,
        isUnknown: false,
        decodedType: cmd.type,
      };
    case 'PRESET_CHANGE':
      return {
        label: 'PRESET_CHANGE',
        summary: `slot=${cmd.slot} "${cmd.name}"`,
        isUnknown: false,
        decodedType: cmd.type,
      };
    case 'PRESET_ACK':
      return {
        label: 'PRESET_ACK',
        summary: `slot=${cmd.slot}`,
        isUnknown: false,
        decodedType: cmd.type,
      };
    case 'DUMP_COMPLETE':
      return {
        label: 'DUMP_COMPLETE',
        summary: 'End of state dump (0xff 0x01)',
        isUnknown: false,
        decodedType: cmd.type,
      };
    case 'UNKNOWN':
    default:
      return {
        label: 'UNKNOWN',
        summary: `Unrecognized IN: 0x${hexByte(data[0])} 0x${hexByte(data[1])} 0x${hexByte(data[2] ?? 0)} 0x${hexByte(data[3] ?? 0)}`,
        isUnknown: true,
        decodedType: 'UNKNOWN',
      };
  }
}

export function formatRelativeTime(ms: number): string {
  return `+${(ms / 1000).toFixed(3)}s`;
}

/**
 * Format the captured USB traffic and user annotations into a self-contained,
 * LLM-ready Markdown report with device metadata, active rig snapshot, timeline,
 * byte diffs, and an unknown-opcode summary.
 */
export function formatUsbLogForLlm(
  entries: readonly UsbLogEntry[],
  context: UsbLogSessionContext,
): string {
  const lines: string[] = [];

  const packetEntries = entries.filter((e): e is UsbPacketLogEntry => e.kind === 'packet');
  const noteEntries = entries.filter((e): e is UsbNoteLogEntry => e.kind === 'note');
  const inCount = packetEntries.filter(e => e.direction === 'in').length;
  const outCount = packetEntries.filter(e => e.direction === 'out').length;
  const unknownPackets = packetEntries.filter(e => e.isUnknown);

  lines.push('# Fender Mustang USB HID Capture');
  lines.push('');
  lines.push('## Session Context');
  lines.push(`- **Exported:** ${context.capturedAtIso}`);
  lines.push(`- **Mode:** ${context.mode === 'usb' ? 'USB HID (Physical Amp)' : context.mode === 'demo' ? 'Demo Mode (Simulated)' : 'Disconnected'}`);
  if (context.deviceName || context.productId !== undefined) {
    const vid = hex16(context.vendorId ?? FENDER_VID);
    const pid = context.productId !== undefined ? hex16(context.productId) : 'unknown';
    const specStr = context.deviceSpec
      ? ` — matched spec: ${context.deviceSpec.name} (${context.deviceSpec.generation}, handshake2=0x${hexByte(context.deviceSpec.handshake2SubCommand)}, presets=${context.deviceSpec.presetCount})`
      : '';
    lines.push(`- **Device:** ${context.deviceName ?? 'Unknown'} (VID=${vid}, PID=${pid}${specStr})`);
  }
  const presetStr =
    context.presetSlot !== null
      ? `Slot ${context.presetSlot} "${context.presetName ?? ''}"`
      : context.presetName ?? 'None';
  lines.push(`- **Active Preset:** ${presetStr}`);
  lines.push(
    `- **Active Amp:** ${context.ampModelName} (${hex16(context.ampModelId)}), Cabinet: ${context.cabinetName} (id=${context.cabinetId})`,
  );
  if (context.effects.length > 0) {
    const fxList = context.effects
      .map(
        fx =>
          `slot ${fx.slot} [${dspTypeLabel(fx.dspType)}] ${fx.name} (${hex16(fx.modelId)}, ${fx.enabled ? 'ON' : 'BYPASSED'})`,
      )
      .join('; ');
    lines.push(`- **Active Effects:** ${fxList}`);
  } else {
    lines.push('- **Active Effects:** None');
  }
  lines.push(
    `- **Summary:** ${entries.length} entries (${outCount} OUT, ${inCount} IN, ${unknownPackets.length} UNKNOWN, ${noteEntries.length} notes)`,
  );
  lines.push('');

  if (unknownPackets.length > 0) {
    lines.push('## Unknown / Undocumented Packet Signatures');
    const grouped = new Map<string, { direction: UsbTrafficDirection; ids: number[]; sample: Uint8Array }>();
    for (const pkt of unknownPackets) {
      const sig = `${pkt.direction.toUpperCase()} ${hexByte(pkt.raw[0] ?? 0)} ${hexByte(pkt.raw[1] ?? 0)} ${hexByte(pkt.raw[2] ?? 0)}`;
      const existing = grouped.get(sig);
      if (existing) {
        existing.ids.push(pkt.id);
      } else {
        grouped.set(sig, { direction: pkt.direction, ids: [pkt.id], sample: pkt.raw });
      }
    }
    for (const [sig, info] of grouped.entries()) {
      const idList =
        info.ids.length > 10
          ? `${info.ids.slice(0, 10).map(id => `#${id}`).join(', ')}, … (${info.ids.length} total)`
          : info.ids.map(id => `#${id}`).join(', ');
      lines.push(`- \`${sig}\` (${info.ids.length}x: ${idList}) — sample: \`${formatCompactHex(info.sample)}\``);
    }
    lines.push('');
  }

  lines.push('## Timeline');
  lines.push('');

  if (entries.length === 0) {
    lines.push('_No packets or annotations recorded._');
    return lines.join('\n');
  }

  for (const entry of entries) {
    const rel = formatRelativeTime(entry.relativeMs);
    if (entry.kind === 'note') {
      lines.push(`### [NOTE #${entry.id} ${rel}] ${entry.text}`);
      lines.push('');
      continue;
    }

    const dir = entry.direction === 'out' ? 'OUT' : 'IN ';
    const delta = `+${entry.deltaMs}ms`;
    lines.push(`\`#${entry.id}\` \`${rel}\` (\`${delta}\`) **${dir}** \`${entry.label}\` — ${entry.summary}`);
    if (entry.diffVsId !== undefined && entry.diffs.length > 0) {
      lines.push(`  - diff vs #${entry.diffVsId}: \`${formatByteDiffs(entry.diffs)}\``);
    }
    lines.push(`  - raw: \`${formatCompactHex(entry.raw)}\``);
  }

  return lines.join('\n');
}
