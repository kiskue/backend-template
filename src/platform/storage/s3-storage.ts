import { readFile, rm } from 'node:fs/promises';
import type { Readable } from 'node:stream';
import {
  DeleteObjectCommand,
  GetObjectCommand,
  NoSuchKey,
  paginateListObjectsV2,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { create as contentDisposition } from 'content-disposition';
import { notFound } from '../errors.js';
import { Turns } from '../turns.js';
import {
  extensionOf,
  FILE_TYPES,
  isFileName,
  LINK_MS,
  type LinkOptions,
  linkStart,
  type Storage,
  type StoredObject,
} from './storage.js';

export interface S3Settings {
  bucket: string;
  region: string;
  /** Only for services other than Amazon, such as Cloudflare R2. */
  endpoint: string | undefined;
  /** Without it, the rights of the server itself are used, which is the safest choice on Amazon. */
  login: { accessKeyId: string; secretAccessKey: string } | undefined;
  /** Several projects and environments can share one bucket. */
  prefix: string;
}

/** Files in a private bucket on Amazon S3 or a compatible service. Links go straight to that service. */
export class S3Storage implements Storage {
  private readonly client: S3Client;
  /** Each file is in memory while it is sent, and one can be 50 MB. */
  private readonly sending = new Turns(3);

  constructor(private readonly settings: S3Settings) {
    const { region, endpoint, login } = settings;
    this.client = new S3Client({
      region,
      ...(endpoint ? { endpoint, forcePathStyle: true } : {}),
      ...(login ? { credentials: login } : {}),
      // Not every compatible service knows the newer checksums.
      requestChecksumCalculation: 'WHEN_REQUIRED',
      responseChecksumValidation: 'WHEN_REQUIRED',
      requestHandler: { connectionTimeout: 5000, requestTimeout: 60_000, throwOnRequestTimeout: true },
    });
  }

  async save(name: string, path: string): Promise<void> {
    const headers = { ContentType: FILE_TYPES[extensionOf(name)], CacheControl: 'private, max-age=900, immutable' };
    await this.sending.run(async () => {
      // From memory instead of a stream, because only then it can be sent again after a network problem.
      const Body = await readFile(path);
      await this.client.send(new PutObjectCommand({ ...this.target(name), ...headers, Body }));
    });
    await rm(path, { force: true });
  }

  async open(name: string): Promise<Readable> {
    try {
      const { Body } = await this.client.send(new GetObjectCommand(this.target(name)));
      return Body as Readable;
    } catch (error) {
      throw error instanceof NoSuchKey ? notFound('File') : error;
    }
  }

  async remove(name: string): Promise<void> {
    await this.client.send(new DeleteObjectCommand(this.target(name)));
  }

  link(name: string, { downloadAs }: LinkOptions = {}): Promise<string> {
    const command = new GetObjectCommand({
      ...this.target(name),
      ...(downloadAs ? { ResponseContentDisposition: contentDisposition(downloadAs) } : {}),
    });
    return getSignedUrl(this.client, command, { expiresIn: LINK_MS / 1000, signingDate: linkStart() });
  }

  async *list(): AsyncGenerator<StoredObject> {
    const Prefix = `${this.settings.prefix}/`;
    for await (const page of paginateListObjectsV2({ client: this.client }, { Bucket: this.settings.bucket, Prefix })) {
      for (const { Key = '', LastModified } of page.Contents ?? []) {
        const name = Key.slice(Prefix.length);
        if (isFileName(name) && LastModified) yield { name, savedAt: LastModified };
      }
    }
  }

  private target(name: string): { Bucket: string; Key: string } {
    if (!isFileName(name)) throw notFound('File');
    return { Bucket: this.settings.bucket, Key: `${this.settings.prefix}/${name}` };
  }
}
