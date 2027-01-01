import { readFile, realpath, stat } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { normalizeQuote, type AnchorChecker, type AnchorInput, type DriftedFile, type MemoryAnchor } from "@brain/contracts";

const MAX_FILE_BYTES = 2 * 1024 * 1024;

interface Checkout {
  root: string;
  repository: string;
}

const isMissing = (error: unknown) => ["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "");

// Opening a network path would send Windows credentials to a host named by the caller.
const isLocalAbsolute = (path: string) => isAbsolute(path) && !/^[\\/]{2}/.test(path);

function escapes(root: string, path: string): boolean {
  const fromRoot = relative(root, path);
  return fromRoot === "" || fromRoot === ".." || fromRoot.startsWith(`..${sep}`) || isAbsolute(fromRoot);
}

async function findCheckout(start: string): Promise<Checkout> {
  if (!isLocalAbsolute(start)) throw new Error("repoRoot must be an absolute local path");
  const origin = await realpath(start);
  for (let root = origin; ; root = dirname(root)) {
    const dotGit = join(root, ".git");
    const info = await stat(dotGit).catch(() => null);
    if (info?.isDirectory()) return { root, repository: root };
    if (info?.isFile()) return { root, repository: await mainCheckout(root, dotGit) };
    if (dirname(root) === root) return { root: origin, repository: origin };
  }
}

/** Follows a linked worktree to its main checkout; submodules and bare repositories stand for themselves. */
async function mainCheckout(root: string, dotGit: string): Promise<string> {
  try {
    const gitDir = resolve(root, (await readFile(dotGit, "utf8")).replace(/^gitdir:\s*/, "").trim());
    if (!isLocalAbsolute(gitDir)) return root;
    const common = resolve(gitDir, (await readFile(join(gitDir, "commondir"), "utf8")).trim());
    return isLocalAbsolute(common) && basename(common) === ".git" ? await realpath(dirname(common)) : root;
  } catch {
    return root;
  }
}

/** Returns normalized text, "missing", or null when the file exists but must not or cannot be read. */
async function readInside(root: string, path: string): Promise<string | "missing" | null> {
  const target = resolve(root, path);
  if (escapes(root, target)) return null;
  try {
    const real = await realpath(target);
    if (escapes(root, real)) return null;
    const info = await stat(real);
    if (!info.isFile() || info.size > MAX_FILE_BYTES) return null;
    return ` ${normalizeQuote(await readFile(real, "utf8"))} `;
  } catch (error) {
    return isMissing(error) ? "missing" : null;
  }
}

export class FileAnchorChecker implements AnchorChecker {
  async verify(repoRoot: string, anchors: AnchorInput[]): Promise<{ anchors: MemoryAnchor[]; unconfirmed: string[] }> {
    const checkout = await findCheckout(repoRoot).catch(() => null);
    if (!checkout) return { anchors: [], unconfirmed: anchors.map((anchor) => anchor.path) };
    const base = await realpath(repoRoot);
    const confirmed: MemoryAnchor[] = [];
    const unconfirmed: string[] = [];
    for (const { path, quote } of anchors) {
      const fromRoot = relative(checkout.root, resolve(base, path));
      const text = isAbsolute(path) ? null : await readInside(checkout.root, fromRoot);
      if (text?.includes(normalizeQuote(quote))) {
        confirmed.push({ repository: checkout.repository, path: fromRoot.split(sep).join("/"), quote: normalizeQuote(quote) });
      } else unconfirmed.push(path);
    }
    return { anchors: confirmed, unconfirmed };
  }

  async findDrift(anchors: MemoryAnchor[], repoRoot?: string): Promise<DriftedFile[]> {
    const caller = repoRoot === undefined ? null : await findCheckout(repoRoot).catch(() => null);
    const drifted = new Map<string, DriftedFile>();
    for (const anchor of anchors) {
      // The caller's checkout may be on another branch, so it is the version that matters to them.
      const root = caller?.repository === anchor.repository ? caller.root : anchor.repository;
      if (!(await stat(root).catch(() => null))?.isDirectory()) continue;
      const text = await readInside(root, anchor.path);
      if (text === "missing") drifted.set(anchor.path, { path: anchor.path, status: "missing" });
      else if (text !== null && !text.includes(anchor.quote)) drifted.set(anchor.path, { path: anchor.path, status: "changed" });
    }
    return [...drifted.values()];
  }
}
