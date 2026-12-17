import { createReadStream } from 'node:fs';
import { connect } from 'node:net';
import { unavailable } from '../../platform/errors.js';

const TIMEOUT_MS = 60_000;

/** Asks a ClamAV server whether a file contains a virus. */
export class VirusScanner {
  constructor(private readonly address: { host: string; port: number }) {}

  /** The name of the virus, or null. When the scanner can't answer, the file is refused. */
  async find(path: string): Promise<string | null> {
    let answer: string;
    try {
      answer = await this.ask(path);
    } catch (error) {
      throw unavailable('Files can not be checked for viruses right now. Please try again', error);
    }
    const virus = /^stream: (.+) FOUND$/.exec(answer)?.[1];
    if (virus) return virus;
    if (answer === 'stream: OK') return null;
    throw unavailable('Files can not be checked for viruses right now', new Error(`ClamAV answered: ${answer}`));
  }

  /** The INSTREAM command: each piece is sent after its length, and an empty piece ends the file. */
  private ask(path: string): Promise<string> {
    return new Promise((resolve, reject) => {
      const socket = connect(this.address);
      let answer = '';
      socket.setTimeout(TIMEOUT_MS, () => socket.destroy(new Error('ClamAV did not answer in time')));
      socket.on('error', reject);
      socket.on('data', (data) => (answer += data.toString('utf8')));
      socket.on('close', () => resolve(answer.replaceAll('\0', '').trim()));
      socket.on('connect', () => {
        void (async () => {
          socket.write('zINSTREAM\0');
          for await (const piece of createReadStream(path) as AsyncIterable<Buffer>) {
            const length = Buffer.alloc(4);
            length.writeUInt32BE(piece.length);
            if (!socket.write(Buffer.concat([length, piece]))) {
              await new Promise((ready) => socket.once('drain', ready).once('close', ready));
            }
            if (socket.destroyed) return;
          }
          socket.write(Buffer.alloc(4));
        })().catch((error: Error) => socket.destroy(error));
      });
    });
  }
}
