import { readFile, writeFile, mkdir, copyFile } from "node:fs/promises";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { build as viteBuild } from "vite";

const root = process.cwd();
const packagePath = path.join(root, "package.json");
const lockPath = path.join(root, "package-lock.json");
const docsPath = path.join(root, "docs");
const cnamePath = path.join(docsPath, "CNAME");

function git(args, options = {}) {
  return execFileSync("git", args, {
    cwd: root,
    encoding: "utf8",
    stdio: options.silent ? ["ignore", "pipe", "pipe"] : "inherit",
  });
}

async function readOptional(filePath) {
  try {
    return await readFile(filePath, "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}

function incrementPatch(version) {
  const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(version);
  if (!match) {
    throw new Error(
      'Versione "' + version + '" non valida: è richiesto il formato MAJOR.MINOR.PATCH senza prerelease.'
    );
  }
  return match[1] + "." + match[2] + "." + (Number(match[3]) + 1);
}

async function main() {
  const branch = git(["branch", "--show-current"], { silent: true }).trim();
  if (branch !== "main") {
    throw new Error('La build con commit automatico può essere eseguita solo sul branch "main".');
  }

  // CNAME is tracked: discard any local or staged edit before doing anything else.
  git(["restore", "--source=HEAD", "--staged", "--worktree", "--", "docs/CNAME"]);
  const cnameContents = git(["show", "HEAD:docs/CNAME"], { silent: true });

  // npm install may create an untracked package-lock.json; handle it below.
  // All other local changes must be committed or stashed.
  const statusLines = git(
    ["status", "--porcelain", "--untracked-files=all"],
    { silent: true }
  )
    .split(/\r?\n/)
    .filter(Boolean);

  const unexpectedChanges = statusLines.filter((line) => {
    const filePath = line.slice(3).replace(/^"|"$/g, "");
    return filePath !== "package-lock.json";
  });

  if (unexpectedChanges.length) {
    throw new Error(
      "Working tree non pulito. Fai commit o stash delle altre modifiche prima di eseguire npm run build."
    );
  }

  git(["remote", "get-url", "origin"], { silent: true });

  const originalPackageText = await readFile(packagePath, "utf8");
  const packageJson = JSON.parse(originalPackageText);
  const newVersion = incrementPatch(packageJson.version);

  const originalLockText = await readOptional(lockPath);

  packageJson.version = newVersion;
  await writeFile(packagePath, JSON.stringify(packageJson, null, 2) + "\n");

  if (originalLockText !== null) {
    const lockJson = JSON.parse(originalLockText);
    lockJson.version = newVersion;
    if (lockJson.packages?.[""]) {
      lockJson.packages[""].version = newVersion;
    }
    await writeFile(lockPath, JSON.stringify(lockJson, null, 2) + "\n");
  }

  try {
    console.log("\nBuilding spotify-tools v" + newVersion + "…\n");
    await viteBuild();

    // Publish the same SPA entry point under /callback/ so the OAuth redirect
    // resolves on GitHub Pages instead of returning a static-hosting 404.
    const callbackPath = path.join(docsPath, "callback");
    await mkdir(callbackPath, { recursive: true });
    await copyFile(path.join(docsPath, "index.html"), path.join(callbackPath, "index.html"));

    // Vite empties docs/ on each build; restore the tracked CNAME exactly as in HEAD.
    await mkdir(docsPath, { recursive: true });
    await writeFile(cnamePath, cnameContents);
  } catch (error) {
    await writeFile(packagePath, originalPackageText);
    if (originalLockText !== null) {
      await writeFile(lockPath, originalLockText);
    }
    await mkdir(docsPath, { recursive: true });
    await writeFile(cnamePath, cnameContents);
    throw error;
  }

  const stagePaths = ["package.json", "docs/"];
  if (originalLockText !== null) stagePaths.splice(1, 0, "package-lock.json");
  git(["add", "--", ...stagePaths]);

  // Make sure CNAME is neither changed in the worktree nor included in the commit.
  git(["restore", "--source=HEAD", "--staged", "--worktree", "--", "docs/CNAME"]);

  const staged = git(["diff", "--cached", "--name-only"], { silent: true })
    .split(/\r?\n/)
    .filter(Boolean);

  if (staged.includes("docs/CNAME")) {
    throw new Error("docs/CNAME è stato incluso per errore nel commit: push annullato.");
  }

  const commitMessage = "chore: new build for v" + newVersion;
  git(["commit", "-m", commitMessage]);
  git(["push", "origin", "main"]);

  console.log("\nBuild v" + newVersion + " completata e pushata su origin/main.");
}

main().catch((error) => {
  console.error("\nBuild non completata: " + error.message);
  process.exitCode = 1;
});
