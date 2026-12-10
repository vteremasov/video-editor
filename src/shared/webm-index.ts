import { PacketSource } from './packet-index';

/** WebM specialization of the shared packet importer. */
export class WebmSource extends PacketSource {
  constructor(file: File) { super(file, 'webm'); }
}
