"""Install the actual issue 8 tarballs and start one isolated, authenticated DSH profile."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import re
import subprocess
import time
from urllib.parse import urlsplit


def read_json(path):
    return json.loads(Path(path).read_text())


def write_json(path, value):
    path.write_text(json.dumps(value, ensure_ascii=False, indent=2) + "\n")


def checked_tarball(artifact):
    path = Path(artifact["path"]).resolve()
    if hashlib.sha256(path.read_bytes()).hexdigest() != artifact["sha256"]:
        raise ValueError(f"Package digest changed: {path.name}")
    return path


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("manifest", type=Path)
    parser.add_argument("profile_id")
    parser.add_argument("directory", type=Path, help="new private directory used by this profile")
    parser.add_argument("dsh_cli", type=Path, help="DSH CLI installed with its base and web-app bundles")
    parser.add_argument("auth_file", type=Path, help="private JSON file for the verifier's login URLs")
    args = parser.parse_args()
    manifest = read_json(args.manifest)
    profile = next(row for row in manifest["profiles"] if row["id"] == args.profile_id)
    base = urlsplit(profile["baseUrl"])
    if base.hostname != "127.0.0.1" or not base.port:
        raise ValueError("The test profile requires its own IPv4 loopback port.")
    artifacts = read_json(args.manifest.resolve().parent / manifest["artifactsFile"])
    packages = {**artifacts["fixedArtifacts"], **artifacts["generatedArtifacts"]}
    host = packages["oldHost" if profile["id"] == "old-host-renderer" else "dshTunnelView"]
    dependencies = {"dsh-tunnel-view": checked_tarball(host).as_uri()}
    bundles = ["@deepseek-ai/dsh-base", "@deepseek-ai/dsh-web-app", "dsh-tunnel-view"]
    renderer = {"old-host-renderer": "rendererA", "package-a": "rendererA", "package-b": "rendererB",
                "api-major-mismatch": "apiMajorMismatch", "disabled": "rendererA"}.get(profile["id"])
    if renderer:
        dependencies["dsh-seedthree-renderer"] = checked_tarball(packages[renderer]).as_uri()
        bundles.append("dsh-seedthree-renderer")

    directory = args.directory.resolve()
    directory.mkdir(mode=0o700, parents=True, exist_ok=False)
    home = directory / "home"
    profile_dir = home / "profiles" / args.profile_id
    profile_dir.mkdir(parents=True)
    fixture = profile.get("fixture")
    if fixture:
        wrapper = directory / "fixture"
        wrapper.mkdir()
        source = Path(__file__).resolve().parent.parent / "fixtures" / "seedthree-profile-assets.mjs"
        (wrapper / "index.js").write_bytes(source.read_bytes())
        write_json(wrapper / "package.json", {"name": "issue8-profile-assets", "version": "1.0.0",
                                             "type": "module", "exports": "./index.js", "private": True})
        dependencies["issue8-profile-assets"] = wrapper.as_uri()
        entries = [{"id": "test-assets", "name": "issue8-profile-assets",
                    "config": {"terrainFile": str((args.manifest.resolve().parent / fixture["terrainFile"]).resolve())}},
                   {"id": "project-vegetation", "name": "dsh-tunnel-view/vegetation",
                    "config": {"acceptanceEnablePresetIds": fixture["acceptancePresetIds"]}}]
    else:
        entries = [{"id": "project-assets", "name": "dsh-tunnel-view/assets",
                    "config": {"dataDir": str(directory / "assets")}}]
    entries.append({"id": "project-formal", "name": "dsh-tunnel-view/formal-scene"})
    write_json(profile_dir / "package.json", {"name": "issue8-" + args.profile_id, "private": True,
               "dependencies": dependencies, "dsh": {"profile": {"bundles": bundles}}})
    (profile_dir / "pnpm-workspace.yaml").write_text("packages: ['.']\nnodeLinker: hoisted\nautoInstallPeers: false\n")
    write_json(profile_dir / "cordis.yml", [])
    write_json(profile_dir / "cordis.patch.yml", [
        {"id": "webserver", "config": {"host": base.hostname, "port": base.port}},
        {"id": "dsh-tunnel-view", "disabled": True}, {"insert": entries}])
    with (directory / "install.log").open("wb") as log:
        subprocess.run(["pnpm", "install", "--ignore-scripts"], cwd=profile_dir, stdout=log,
                       stderr=subprocess.STDOUT, check=True)
    with (directory / "server.log").open("wb") as log:
        server = subprocess.Popen([str(args.dsh_cli.resolve()), "--profile", args.profile_id, "--no-open"],
                                  env={**os.environ, "DSH_HOME": str(home)}, cwd=profile_dir,
                                  stdout=log, stderr=subprocess.STDOUT, start_new_session=True)
    (directory / "server.pid").write_text(f"{server.pid}\n")
    login_pattern = re.compile(re.escape(profile["baseUrl"]) + r"/\?token=[A-Za-z0-9._~%+-]+")
    try:
        for _ in range(240):
            if server.poll() is not None:
                raise RuntimeError(f"DSH exited; see the local {directory}/server.log")
            login = login_pattern.search((directory / "server.log").read_text(errors="replace"))
            if login:
                break
            time.sleep(0.5)
        else:
            raise TimeoutError(f"DSH did not announce a login at {base.netloc}")
        # Profiles are prepared serially. Replace the private file atomically while browsers read it.
        auth = args.auth_file.resolve()
        auth.parent.mkdir(parents=True, mode=0o700, exist_ok=True)
        values = read_json(auth) if auth.exists() else {}
        values[profile["loginUrlEnv"]] = login.group()
        temporary = auth.with_suffix(f".{os.getpid()}.tmp")
        with open(temporary, "x", opener=lambda p, f: os.open(p, f, 0o600)) as stream:
            json.dump(values, stream)
        temporary.replace(auth)
    except BaseException:
        server.terminate()
        raise
    print(f'{args.profile_id} ready at {base.netloc}, PID {server.pid}')


if __name__ == "__main__":
    main()
