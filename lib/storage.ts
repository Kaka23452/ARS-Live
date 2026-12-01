import fs from 'fs/promises';
import path from 'path';
import { randomBytes } from 'crypto';

export const UPLOAD_DIR = process.env.UPLOAD_DIR || './public/uploads';
// NaN guard (Fix LATER 28h): a bad MAX_FILE_SIZE used to parse to NaN
// and surprise formidable — same pattern as lib/concurrency.ts.
const parsedMaxFileSize = parseInt(process.env.MAX_FILE_SIZE || '2147483648', 10);
export const MAX_FILE_SIZE =
  Number.isNaN(parsedMaxFileSize) || parsedMaxFileSize < 1 ? 2147483648 : parsedMaxFileSize; // 2GB

export async function ensureUploadDir() {
  try {
    await fs.mkdir(UPLOAD_DIR, { recursive: true });
  } catch (error) {
    console.error('Error creating upload directory:', error);
  }
}

export function generateFileName(originalName: string): string {
  const ext = path.extname(originalName);
  const name = randomBytes(16).toString('hex');
  return `${name}${ext}`;
}

export async function saveFile(buffer: Buffer, filename: string): Promise<string> {
  await ensureUploadDir();
  const filePath = path.join(UPLOAD_DIR, filename);
  await fs.writeFile(filePath, buffer);
  return filePath;
}

// Copy an already-spooled upload temp file to its final location without
// loading it into RAM. formidable spools the upload to disk, so a whole
// (up to 2 GB) file must never be read into a Buffer first (OOM risk).
// copyFile (not rename) works when the temp dir is on another filesystem.
export async function saveUploadedFile(tempFilePath: string, filename: string): Promise<string> {
  await ensureUploadDir();
  const filePath = path.join(UPLOAD_DIR, filename);
  await fs.copyFile(tempFilePath, filePath);
  return filePath;
}

export async function deleteFile(filePath: string): Promise<void> {
  try {
    await fs.unlink(filePath);
  } catch (error) {
    console.error('Error deleting file:', error);
  }
}

export async function getFileSize(filePath: string): Promise<number> {
  const stats = await fs.stat(filePath);
  return stats.size;
}

export function isVideoFile(filename: string): boolean {
  const ext = path.extname(filename).toLowerCase();
  return ['.mp4', '.avi', '.mov', '.mkv', '.webm'].includes(ext);
}

export function isAudioFile(filename: string): boolean {
  const ext = path.extname(filename).toLowerCase();
  return ['.mp3', '.m4a', '.wav', '.ogg', '.flac', '.aac'].includes(ext);
}

export function isHtmlFile(filename: string): boolean {
  const ext = path.extname(filename).toLowerCase();
  return ['.html', '.htm'].includes(ext);
}