#!/usr/bin/env python3
"""Zip an allowlisted public app tree, refusing source maps, project source and user state.
Called only by scripts/package-public.mjs; never read or zip the source project directory itself.
"""
import os
import pathlib
import sys
import zipfile


def pack(app: pathlib.Path, output: pathlib.Path) -> None:
    app = app.resolve(strict=True)
    if output.exists():
        raise RuntimeError(f"Refusing to overwrite: {output}")
    expected = {"node.exe", "START.cmd", "README.txt", ".env.example", "package.json",
                "bin", "dist", "node_modules", "licenses"}
    actual = {p.name for p in app.iterdir()}
    if actual != expected:
        raise RuntimeError(f"Unexpected app top-level paths: {actual ^ expected}")
    entries = []
    files = set()
    for dirname, dirs, names in os.walk(app, followlinks=False):
        d = pathlib.Path(dirname)
        dirs[:] = sorted(x for x in dirs if not (d.name == "node_modules" and x == ".bin"))
        for x in dirs:
            if (d / x).is_symlink():
                raise RuntimeError(f"Symlinked directory not allowed: {d / x}")
        for name in sorted(names):
            p = d / name
            if p.is_symlink() or not p.is_file():
                raise RuntimeError(f"Symlink/special file not allowed: {p}")
            rel = p.relative_to(app).as_posix()
            # Our build output is exclusively the one protected backend bundle + a translation-key JSON,
            # Vite's compiled assets, and runtime docs/launchers. Published npm packages are third-party code.
            if rel.startswith("bin/") and rel not in {"bin/server/main.mjs", "bin/server/vanilla-lang-keys.json"}:
                raise RuntimeError(f"Unexpected backend file: {rel}")
            if rel.startswith("dist/") and not rel.endswith((".js", ".css", ".html", ".png", ".svg", ".webp", ".ico")):
                raise RuntimeError(f"Unexpected browser file: {rel}")
            if not rel.startswith("node_modules/") and rel.endswith((".ts", ".tsx", ".map")):
                raise RuntimeError(f"Our source or source map in release: {rel}")
            if rel.startswith(("src/", "tests/", "scripts/", "docs/", "data/", "logs/", "test-env/", "backups/")):
                raise RuntimeError(f"Private project file in release: {rel}")
            if pathlib.PurePosixPath(rel).name in {".env", "accounts.json", "backend.pid"}:
                raise RuntimeError(f"User state / credentials in release: {rel}")
            files.add(rel)
            entries.append((p, app.name + "/" + rel))
    required = {"node.exe", "START.cmd", "README.txt", ".env.example", "bin/server/main.mjs",
                "bin/server/vanilla-lang-keys.json", "dist/index.html", "licenses/Node-LICENSE",
                "licenses/DEPENDENCIES.txt"}
    if missing := required - files:
        raise RuntimeError(f"Missing runtime files: {sorted(missing)}")
    if not any(s.startswith("node_modules/minecraft-protocol/") for s in files):
        raise RuntimeError("minecraft-protocol not installed in release")
    if not any(s.startswith("node_modules/prismarine-auth/") for s in files):
        raise RuntimeError("prismarine-auth not installed in release")
    with zipfile.ZipFile(output, "x", compression=zipfile.ZIP_DEFLATED,
                         compresslevel=6, allowZip64=True) as archive:
        for p, arcname in entries:
            archive.write(p, arcname)
    with zipfile.ZipFile(output) as archive:
        if bad := archive.testzip():
            raise RuntimeError(f"Archive CRC failed: {bad}")
        if {entry.filename for entry in archive.infolist()} != {n for _, n in entries}:
            raise RuntimeError("Archive manifest mismatch")
    print(f"Archive OK: {len(entries)} files; {output.stat().st_size / 1048576:.1f} MiB (ZIP)")


if __name__ == "__main__":
    if len(sys.argv) != 3:
        sys.exit("usage: release-zip.py APP_DIR OUTPUT_ZIP")
    pack(pathlib.Path(sys.argv[1]), pathlib.Path(sys.argv[2]))
