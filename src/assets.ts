import fs from "node:fs";
import path from "node:path";

/**
 * Reads an optional static asset relative to the project working directory.
 * Returns undefined when missing so startup is never blocked by absent assets.
 */
export function readOptionalAsset(relativePath: string, logPrefix = "[assets]"): Buffer | undefined {
  const assetPath = path.resolve(process.cwd(), relativePath);
  try {
    return fs.readFileSync(assetPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
      console.warn(`${logPrefix} Failed to read asset ${assetPath}:`, err);
    }
    return undefined;
  }
}
