import fs from 'fs';
import path from 'path';

const DEFAULT_ACTIVE_SLOT_FILE = '/data/.active-slot';

export function getActiveSlotFile(): string {
  return process.env.ACTIVE_SLOT_FILE || DEFAULT_ACTIVE_SLOT_FILE;
}

export function shouldStartPaused(): boolean {
  if (process.env.WAIT_FOR_PROMOTE === '1') {
    const slot = process.env.SLOT_NAME?.trim();
    if (!slot) return true;
    try {
      const active = fs.readFileSync(getActiveSlotFile(), 'utf8').trim();
      return active !== slot;
    } catch {
      return true;
    }
  }
  const slot = process.env.SLOT_NAME?.trim();
  if (!slot) return false;
  try {
    const active = fs.readFileSync(getActiveSlotFile(), 'utf8').trim();
    if (!active) return false;
    return active !== slot;
  } catch {
    return false;
  }
}

export function markActiveSlot(): void {
  const slot = process.env.SLOT_NAME?.trim();
  if (!slot) return;
  const filePath = getActiveSlotFile();
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = `${filePath}.tmp.${process.pid}.${Date.now()}`;
  fs.writeFileSync(tmp, `${slot}\n`, 'utf8');
  fs.renameSync(tmp, filePath);
}
