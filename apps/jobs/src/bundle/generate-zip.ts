import { contentTypeForPath, isCompressibleContentType } from "@agent-paste/storage";
import { type Zippable, zipSync } from "fflate";

// zipSync writes each entry's sizes and CRC into its local header with no data descriptor,
// so readers that check local headers against the central directory (7-Zip) accept it.
export function buildRevisionZip(files: ReadonlyArray<{ path: string; bytes: Uint8Array }>): Uint8Array {
  const entries: Zippable = Object.create(null);
  for (const file of files) {
    if (Object.hasOwn(entries, file.path)) {
      throw new Error(`duplicate_revision_path:${file.path}`);
    }
    entries[file.path] = isCompressibleContentType(contentTypeForPath(file.path))
      ? file.bytes
      : [file.bytes, { level: 0 }];
  }
  return zipSync(entries);
}
