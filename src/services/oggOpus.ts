import { Transform, TransformCallback } from 'stream';

/**
 * Wraps Discord's Opus packets in an Ogg container, without decoding them.
 *
 * **Why this exists at all.** Today the first thing that reaches disk is already a
 * derivative: the packets are decoded to PCM and re-encoded to FLAC while the
 * session is being recorded. If anything in that chain is wrong — and the chain
 * runs once, live, with no second chance — the bytes Discord actually sent were
 * never written down anywhere. The failure is unrecoverable by construction.
 *
 * Writing the packets themselves inverts that. Everything downstream becomes a
 * pure function of a file that still exists, so a bad decode, a bad filter or a
 * bad mix is a re-run rather than a lost session. It also leaves behind a corpus
 * of real Discord traffic, which is the only honest material to test this
 * pipeline against.
 *
 * **Why Ogg and not our own framing.** Opus packets have no self-delimiting
 * framing, so concatenating them loses the boundaries and the file is
 * unrecoverable. A length-prefixed format of our own would be fewer lines and
 * would make the archive readable by exactly one program — ours, including its
 * bugs. Ogg is what ffmpeg, VLC and a human with a media player already read, so
 * a session survives us.
 *
 * The `prism-media` we depend on (1.3.5) has no Ogg *writer* — only `OggDemuxer`
 * — and the version that does is a 2.0.0 alpha with known ESM problems, which is
 * not a thing to put underneath audio ingestion.
 *
 * Structure and the CRC parameters are the Ogg specification (RFC 3533); the
 * shape of a one-packet-per-page writer for this exact job was read from
 * CraigChat/craig (ISC), which has been recording Discord this way for years.
 */

/** Page header flags, RFC 3533 §6. 0x01, a continued packet, never occurs: one packet per page. */
const BEGIN_OF_STREAM = 0x02;
const END_OF_STREAM = 0x04;

/**
 * Ogg's CRC-32: polynomial 0x04c11db7, no input or output reflection, no final
 * xor. Deliberately not the common zlib CRC-32, which is a different function
 * with the same name — using it produces pages every decoder rejects.
 */
const CRC_TABLE = (() => {
    const table = new Uint32Array(256);
    for (let value = 0; value < 256; value++) {
        let crc = value << 24;
        for (let bit = 0; bit < 8; bit++) {
            crc = crc & 0x80000000 ? (crc << 1) ^ 0x04c11db7 : crc << 1;
        }
        table[value] = crc >>> 0;
    }
    return table;
})();

function oggCrc(buffer: Buffer): number {
    let crc = 0;
    for (const byte of buffer) {
        crc = ((crc << 8) ^ CRC_TABLE[((crc >>> 24) ^ byte) & 0xff]) >>> 0;
    }
    return crc;
}

/** One 20ms Opus frame at 48kHz, in samples — the unit a granule position counts. */
export const SAMPLES_PER_FRAME = 960;

export interface OggOpusOptions {
    channelCount?: number;
    sampleRate?: number;
    /**
     * Samples the decoder should discard at the start, per the Opus spec. 3840 is
     * what Discord's own encoder declares.
     */
    preSkip?: number;
    /** Distinguishes the logical stream inside the file; any value does for one stream. */
    serialNumber?: number;
}

/**
 * A Transform that takes Opus packets (object mode in) and emits Ogg pages.
 *
 * One packet per page. A muxer that packs several packets into a page produces a
 * smaller file, and produces it only once enough packets have arrived — which
 * means a recording killed mid-session loses the tail it was still holding. One
 * page per packet costs ~27 bytes of header per 20ms and makes every byte written
 * a byte that survives a `SIGKILL`.
 */
export class OggOpusWriter extends Transform {
    private readonly channelCount: number;
    private readonly sampleRate: number;
    private readonly preSkip: number;
    private readonly serialNumber: number;
    private pageSequence = 0;
    private granulePosition = 0;
    private headersWritten = false;

    constructor(options: OggOpusOptions = {}) {
        super({ writableObjectMode: true, readableObjectMode: false });
        this.channelCount = options.channelCount ?? 2;
        this.sampleRate = options.sampleRate ?? 48000;
        this.preSkip = options.preSkip ?? 3840;
        this.serialNumber = options.serialNumber ?? (Math.random() * 0xffffffff) >>> 0;
    }

    /** `OpusHead`, RFC 7845 §5.1 — built from the parameters, not pasted as a blob. */
    private opusHead(): Buffer {
        const head = Buffer.alloc(19);
        head.write('OpusHead', 0, 'ascii');
        head.writeUInt8(1, 8);                        // version
        head.writeUInt8(this.channelCount, 9);
        head.writeUInt16LE(this.preSkip, 10);
        head.writeUInt32LE(this.sampleRate, 12);
        head.writeInt16LE(0, 16);                     // output gain
        head.writeUInt8(0, 18);                       // channel mapping family
        return head;
    }

    /** `OpusTags`, RFC 7845 §5.2 — a vendor string and no user comments. */
    private opusTags(): Buffer {
        const vendor = Buffer.from('lestapenna', 'utf8');
        const tags = Buffer.alloc(8 + 4 + vendor.length + 4);
        tags.write('OpusTags', 0, 'ascii');
        tags.writeUInt32LE(vendor.length, 8);
        vendor.copy(tags, 12);
        tags.writeUInt32LE(0, 12 + vendor.length);    // user comment count
        return tags;
    }

    private page(payload: Buffer, granulePosition: number, flags: number): Buffer {
        // The segment table splits the payload into runs of up to 255 bytes, and a
        // packet whose length is a multiple of 255 needs a trailing zero segment or
        // a decoder reads it as continuing into the next page.
        //
        // An EMPTY payload is not a zero-length packet, it is NO packet: the page
        // carries zero segments. Writing one segment of length zero instead — which
        // is what `floor(0/255) + 1` does — hands the decoder an empty Opus packet,
        // and ffmpeg answers «Packet processing failed: Invalid data found». That
        // was in the first version of this file, on the end-of-stream page, where it
        // produced a perfectly playable file with an error printed after every read.
        const segmentCount = payload.length === 0 ? 0 : Math.floor(payload.length / 255) + 1;
        const header = Buffer.alloc(27 + segmentCount);

        header.write('OggS', 0, 'ascii');
        header.writeUInt8(0, 4);                       // stream structure version
        header.writeUInt8(flags, 5);
        // 6 of the 8 granule bytes: Node cannot write a 64-bit integer here without
        // BigInt, and 2^48 samples is 186 years at 48kHz.
        header.writeUIntLE(granulePosition, 6, 6);
        header.writeUInt32LE(0, 12);
        header.writeUInt32LE(this.serialNumber, 14);
        header.writeUInt32LE(this.pageSequence++, 18);
        header.writeUInt32LE(0, 22);                   // CRC, filled in below
        header.writeUInt8(segmentCount, 26);

        let remaining = payload.length;
        for (let i = 0; i < segmentCount; i++) {
            header.writeUInt8(Math.min(remaining, 255), 27 + i);
            remaining -= 255;
        }

        const page = Buffer.concat([header, payload]);
        page.writeUInt32LE(oggCrc(page), 22);
        return page;
    }

    private writeHeaders(): void {
        // Both header pages carry granule position 0: they describe the stream, they
        // are not part of it.
        this.push(this.page(this.opusHead(), 0, BEGIN_OF_STREAM));
        this.push(this.page(this.opusTags(), 0, 0));
        this.headersWritten = true;
    }

    _transform(packet: Buffer, _encoding: string, callback: TransformCallback): void {
        try {
            if (!this.headersWritten) this.writeHeaders();
            this.granulePosition += SAMPLES_PER_FRAME;
            this.push(this.page(packet, this.granulePosition, 0));
            callback();
        } catch (error) {
            callback(error as Error);
        }
    }

    _flush(callback: TransformCallback): void {
        try {
            // A stream that never received a packet still gets its headers, so the file
            // is a valid empty recording rather than zero bytes nobody can identify.
            if (!this.headersWritten) this.writeHeaders();
            // An empty end-of-stream page: the marker belongs on a page of its own so
            // the last packet's page is complete the moment it is written.
            this.push(this.page(Buffer.alloc(0), this.granulePosition, END_OF_STREAM));
            callback();
        } catch (error) {
            callback(error as Error);
        }
    }
}
