import { describe, expect, it } from 'vitest';
import { DspType } from '../models';
import { DemoProtocol } from '../protocol/demo_protocol';
import { PacketBuilder } from '../protocol/packet_builder';
import {
  classifyPacket,
  computeByteDiff,
  formatByteDiffs,
  formatCompactHex,
  formatFullHexDump,
  formatUsbLogForLlm,
  parseHexPacket,
  type UsbLogEntry,
  type UsbLogSessionContext,
} from '../protocol/traffic_logger';

describe('traffic_logger', () => {
  describe('classifyPacket', () => {
    it('classifies outgoing handshake, state request, apply, and preset packets', () => {
      expect(classifyPacket('out', PacketBuilder.handshake1()).label).toBe('HANDSHAKE_1');
      expect(classifyPacket('out', PacketBuilder.handshake2(0xc1)).label).toBe('HANDSHAKE_2');
      expect(classifyPacket('out', PacketBuilder.requestState()).label).toBe('REQUEST_STATE');
      expect(classifyPacket('out', PacketBuilder.applyChange().build()).label).toBe('APPLY_CHANGE');

      const load = classifyPacket('out', PacketBuilder.loadPreset(7).build());
      expect(load.label).toBe('LOAD_PRESET');
      expect(load.summary).toContain('slot=7');

      const save = classifyPacket('out', PacketBuilder.savePreset(3, 'Blues Lead').build());
      expect(save.label).toBe('SAVE_PRESET');
      expect(save.summary).toContain('Blues Lead');
    });

    it('classifies outgoing DSP write and bypass packets', () => {
      const ampPkt = PacketBuilder.fromAmpState({
        modelId: 0x7500,
        cabinetId: 0x09,
        knobs: new Array(32).fill(0),
      }).build();
      const ampRes = classifyPacket('out', ampPkt);
      expect(ampRes.label).toBe('DSP_WRITE');
      expect(ampRes.summary).toContain("'65 Twin Reverb");

      const bypassPkt = PacketBuilder.bypass(2, false, DspType.DELAY).build();
      const bypassRes = classifyPacket('out', bypassPkt);
      expect(bypassRes.label).toBe('BYPASS_SET');
      expect(bypassRes.summary).toContain('slot=2');
      expect(bypassRes.summary).toContain('BYPASSED');
    });

    it('classifies incoming live knob change with amp knob name', () => {
      const pkt = new Uint8Array(64);
      pkt[0] = 0x05;
      pkt[1] = 0xc3;
      pkt[2] = 0x02; // AMP
      pkt[5] = 6; // bass
      pkt[10] = 0x84; // 132
      const res = classifyPacket('in', pkt);
      expect(res.label).toBe('KNOB_CHANGE');
      expect(res.isUnknown).toBe(false);
      expect(res.summary).toContain('bass');
      expect(res.summary).toContain('132');
    });

    it('flags undocumented incoming packets such as tuner notifications as UNKNOWN', () => {
      const pkt = new Uint8Array(64);
      pkt[0] = 0x0a;
      pkt[1] = 0x01;
      pkt[2] = 0x01;
      const res = classifyPacket('in', pkt);
      expect(res.label).toBe('UNKNOWN');
      expect(res.isUnknown).toBe(true);
      expect(res.summary).toContain('0x0a 0x01 0x01');
    });
  });

  describe('hex helpers and diffing', () => {
    it('parses space/comma/0x hex strings into 64-byte packets and rejects invalid input', () => {
      const parsed = parseHexPacket('0x0a, 01 01 01 01');
      expect(parsed).toBeInstanceOf(Uint8Array);
      if (parsed instanceof Uint8Array) {
        expect(parsed.length).toBe(64);
        expect(Array.from(parsed.slice(0, 6))).toEqual([0x0a, 0x01, 0x01, 0x01, 0x01, 0x00]);
      }

      expect(parseHexPacket('')).toEqual(expect.objectContaining({ error: expect.any(String) }));
      expect(parseHexPacket('0a zz')).toEqual(expect.objectContaining({ error: expect.any(String) }));
    });

    it('computes byte diffs cleanly', () => {
      const a = new Uint8Array(64);
      const b = new Uint8Array(64);
      a[0] = 0x05;
      b[0] = 0x05;
      a[10] = 0x40;
      b[10] = 0x45;
      const diffs = computeByteDiff(a, b);
      expect(diffs).toEqual([{ offset: 10, prev: 0x40, next: 0x45 }]);
      expect(formatByteDiffs(diffs)).toBe('[10] 0x40->0x45');
    });

    it('formats compact hex and 4-row 64-byte hex dumps', () => {
      const pkt = new Uint8Array(64);
      pkt[0] = 0x0a;
      pkt[1] = 0x01;
      pkt[2] = 0x01;
      expect(formatCompactHex(pkt)).toContain('0a 01 01');
      expect(formatCompactHex(pkt)).toContain('len=64');
      expect(formatFullHexDump(pkt).split('\n')).toHaveLength(4);
    });
  });

  describe('formatUsbLogForLlm', () => {
    it('renders session context, annotations, byte diffs, and unknown packet summary', () => {
      const tunerRaw = new Uint8Array(64);
      tunerRaw[0] = 0x0a;
      tunerRaw[1] = 0x01;
      tunerRaw[2] = 0x01;

      const entries: UsbLogEntry[] = [
        {
          kind: 'note',
          id: 1,
          timestampMs: 1000,
          relativeMs: 0,
          deltaMs: 0,
          text: 'I now press the tuner button on the amp',
        },
        {
          kind: 'packet',
          id: 2,
          timestampMs: 1250,
          relativeMs: 250,
          deltaMs: 250,
          direction: 'in',
          raw: tunerRaw,
          label: 'UNKNOWN',
          summary: 'Unrecognized IN: 0x0a 0x01 0x01 0x00',
          isUnknown: true,
          diffs: [],
        },
      ];

      const ctx: UsbLogSessionContext = {
        capturedAtIso: '2026-12-23T03:00:00.000Z',
        mode: 'usb',
        deviceName: 'Mustang III (V.2)',
        vendorId: 0x1ed8,
        productId: 0x0016,
        presetSlot: 4,
        presetName: 'Clean Twin',
        ampModelId: 0x7500,
        ampModelName: "'65 Twin Reverb",
        cabinetId: 9,
        cabinetName: "2x12 '65 Twin",
        effects: [],
      };

      const md = formatUsbLogForLlm(entries, ctx);
      expect(md).toContain('# Fender Mustang USB HID Capture');
      expect(md).toContain('Mustang III (V.2)');
      expect(md).toContain('PID=0x0016');
      expect(md).toContain('### [NOTE #1 +0.000s] I now press the tuner button on the amp');
      expect(md).toContain('## Unknown / Undocumented Packet Signatures');
      expect(md).toContain('IN 0a 01 01');
      expect(md).toContain('0a 01 01 00');
    });
  });

  describe('DemoProtocol sendListener tap', () => {
    it('notifies sendListeners whenever sendPacket is called', async () => {
      const demo = new DemoProtocol();
      await demo.connect();

      const sent: Uint8Array[] = [];
      const listener = (pkt: Uint8Array) => sent.push(pkt);
      demo.addSendListener(listener);

      await demo.sendPacket(PacketBuilder.requestState());
      expect(sent.length).toBe(1);
      expect(sent[0][0]).toBe(0xff);
      expect(sent[0][1]).toBe(0xc1);

      demo.removeSendListener(listener);
      await demo.sendPacket(PacketBuilder.applyChange().build());
      expect(sent.length).toBe(1);
    });
  });
});
