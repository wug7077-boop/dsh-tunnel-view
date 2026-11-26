"""Compare authenticated candidate preview PNGs to the original renderer at native size."""

import argparse
import hashlib
import json
import tarfile
from pathlib import Path

import numpy as np
from PIL import Image, ImageDraw


def read(path):
    return json.loads(path.read_text())


def stream_sha256(stream):
    sha = hashlib.sha256()
    for chunk in iter(lambda: stream.read(1024 * 1024), b""):
        sha.update(chunk)
    return sha.hexdigest()


def digest(path):
    with path.open("rb") as stream:
        return stream_sha256(stream)


def require(value, message):
    if not value:
        raise ValueError(message)


def load_candidates(directories):
    candidates = {}
    for directory in directories:
        report = read(directory / "report.json")
        inputs = read(directory / "inputs.json")
        configs = {row["id"]: row for row in inputs["cases"]}
        for row in report["cases"]:
            if not row.get("passed") or not row.get("receipt"):
                continue
            require(row["id"] not in candidates, f"Duplicate candidate {row['id']}")
            candidates[row["id"]] = (directory, report, inputs, row, configs[row["id"]])
    return candidates


def packaged_textures(path):
    prefix = "package/dist/public/seedthree-assets/"
    files = {}
    with tarfile.open(path, "r|gz") as archive:
        for member in archive:
            if member.isfile() and member.name.startswith(prefix) and member.name.endswith(".png"):
                key = member.name[len(prefix):]
                require(key not in files, "Duplicate packaged texture " + key)
                files[key] = {"bytes": member.size, "sha256": stream_sha256(archive.extractfile(member))}
    require(files, "Renderer package contains no textures at its public asset path")
    return {"digest": digest(path), "files": files}


def compare_species_textures(reference, candidate, archive):
    require(all(r["status"] == 200 and r["path"].startswith("/seedthree-assets/") for r in reference["requests"]),
            reference["id"] + " has failed or unexpected original HTTP requests")
    original = {r["path"][len("/seedthree-assets/"):] for r in reference["requests"]}
    actual = {}
    for request in candidate["requests"]:
        path = request["path"]
        blob = {k: request[k] for k in ("bytes", "sha256")}
        require(request["status"] == 200 and blob == archive["files"].get(path), "Package response mismatch " + path)
        actual[path] = blob
    require(original == actual.keys(), reference["id"] + " changed the set of actual texture requests")
    return actual


def rgb(path):
    with Image.open(path) as image:
        return np.array(image.convert("RGB"), dtype=np.int16)


def canvas_region(image, width, height):
    # Playwright rounds a fractional DOM bounding box outwards. Accept only one
    # extra row/column and only when exactly one whole outside edge is page white.
    h, w = image.shape[:2]
    require(w in (width, width + 1) and h in (height, height + 1), "Unexpected screenshot dimensions")
    left, top = 0, 0
    if w > width:
        borders = [bool((image[:, x] == 255).all()) for x in (0, -1)]
        require(sum(borders) == 1, "Cannot identify the outside page column")
        left = int(borders[0])
    if h > height:
        borders = [bool((image[y] == 255).all()) for y in (0, -1)]
        require(sum(borders) == 1, "Cannot identify the outside page row")
        top = int(borders[0])
    return image[top:top + height, left:left + width], [left, top, left + width, top + height]


def compare(directory, row, candidate, manifest, output, invisible, native_required):
    case = row["id"]
    new_dir, proof, inputs, new, item = candidate
    old = next(record for record in manifest["cases"] if record["id"] == case)
    require(old == item, f"{case} input config or shader mismatch")
    require(manifest["environment"] == inputs["environment"], f"{case} environment mismatch")
    require(manifest["size"] == inputs["size"], f"{case} canvas size mismatch")
    require(manifest["sha256"] == proof["fixture"]["sha256"], f"{case} GLB mismatch")
    for key in ("modelId", "versionId"):
        require(manifest[key] == proof["fixture"][key], f"{case} {key} mismatch")
    require(manifest["presetId"] == proof["fixture"]["preset"], f"{case} preset mismatch")
    for key in ("meshNodeId", "gltfNodeIndex", "gltfMeshIndex", "primitiveIndex"):
        require(manifest["binding"][key] == proof["fixture"]["binding"][key], f"{case} {key} mismatch")
    pose = new["snapshot"]["pose"]
    for key in ("eye", "target", "fov"):
        require(row["view"][key] == pose[key], f"{case} camera {key} mismatch")
    old_path = directory / (case + ".png")
    screenshot_path = new_dir / (case + ".png")
    a, screenshot = rgb(old_path), rgb(screenshot_path)
    hidden = rgb(directory / (case + "-hidden.png"))
    h, w = a.shape[:2]
    require((new["receipt"]["width"], new["receipt"]["height"]) == (w, h), f"{case} drawing-buffer size mismatch")
    registered, crop = canvas_region(screenshot, w, h)
    frame = new.get("framebuffer")
    require(frame or not native_required, f"{case} has no native framebuffer capture")
    new_path = screenshot_path
    if frame:
        require(frame["file"] == case + "-buffer.png", f"{case} invalid framebuffer filename")
        new_path = new_dir / frame["file"]
    b = rgb(new_path) if frame else registered
    require(a.shape == b.shape == hidden.shape and
            (w, h) == (inputs["size"]["width"], inputs["size"]["height"]), f"{case} PNG size mismatch")
    # The sensor is RGB8. A separate target-off image lets the report isolate errors
    # on the old canopy/ground instead of letting the common sky dilute the mean.
    delta = np.abs(a - b)
    peak = delta.max(axis=2)
    affected = np.any(a != hidden, axis=2)
    require(row["receipt"]["unstablePixels"] == new["receipt"]["controlChangedPixels"] == 0,
            f"{case} control framebuffer changed during layer isolation")
    require(affected.sum() == row["receipt"]["changedPixels"], f"{case} raw reference mask disagrees with GL readback")
    require(bool(affected.any()) != invisible, f"{case} unexpected reference visibility")
    require(new["receipt"]["changedPixels"] > 0, f"{case} candidate makes no isolated contribution")
    target_delta = delta[affected]
    heat = np.minimum(255, peak * 4).astype(np.uint8)
    triptych = Image.new("RGB", (w * 3, h + 24), "#242424")
    for i, (label, image) in enumerate([
        ("legacy", Image.fromarray(a.astype(np.uint8))),
        ("package", Image.fromarray(b.astype(np.uint8))),
        ("max absolute RGB difference x4", Image.fromarray(heat).convert("RGB")),
    ]):
        triptych.paste(image, (w * i, 24))
        ImageDraw.Draw(triptych).text((w * i + 5, 5), label, fill="white")
    triptych.save(output / (case + ".png"))
    return {
        "id": case, "kind": row["kind"], "old": str(old_path), "new": str(new_path),
        "legacyPngSha256": digest(old_path), "candidatePngSha256": digest(new_path),
        "hostSha256": proof["hostSha256"], "rendererSha256": proof["rendererSha256"],
        "pose": pose, "size": [w, h], "pixels": w*h, "candidateScreenshotRegion": crop,
        "candidateSource": "framebuffer" if frame else "registered DOM screenshot",
        "candidateDomVsBufferChangedPixels": int(np.count_nonzero(np.any(b != registered, axis=2))) if frame else None,
        "identicalPixels": int(np.count_nonzero(peak == 0)),
        "changedPixels": int(np.count_nonzero(peak)), "above8": int(np.count_nonzero(peak > 8)),
        "above32": int(np.count_nonzero(peak > 32)),
        "meanAbsoluteRGB8": round(float(delta.mean()), 4),
        "maxRGB8": int(peak.max()), "oldTargetPixels": int(affected.sum()),
        "oldTargetMeanAbsoluteRGB8": round(float(target_delta.mean()), 4) if target_delta.size else None,
        "changedOnOldTarget": int(np.count_nonzero(peak[affected])),
        "candidateTargetPixels": new["receipt"]["changedPixels"],
        "expectedInvisibleReference": invisible,
        "oldReceipt": row["receipt"], "candidateReceipt": new["receipt"],
        "oldTiers": row["snapshot"]["tiers"], "newTiers": new["snapshot"]["tiers"],
        "oldOuter": row["snapshot"]["outer"], "newOuter": new["snapshot"]["outer"],
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--reference", type=Path, action="append", required=True)
    parser.add_argument("--candidate", type=Path, action="append", required=True)
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--only", help="Comma-separated case IDs")
    parser.add_argument("--expect-invisible-reference", action="append", default=[], metavar="CASE",
                        help="Require zero old pixels with a submitted draw and a visible repaired candidate")
    parser.add_argument("--renderer-archive", type=Path, help="Verify actual species HTTP paths, sizes and SHA-256 against this tarball")
    parser.add_argument("--require-framebuffer", action="store_true", help="Require native candidate PNGs for every case")
    args = parser.parse_args()
    args.output.mkdir(parents=True, exist_ok=True)
    candidates = load_candidates(args.candidate)
    archive = packaged_textures(args.renderer_archive) if args.renderer_archive else None
    selected = set(args.only.split(",")) if args.only else None
    rows, seen = [], set()
    invisible_cases = set(args.expect_invisible_reference)
    for directory in args.reference:
        proof = read(directory / "legacy.json")
        manifest = read(directory / "reference-inputs.json")
        require(not proof["preflight"], "Preflight has no reference image")
        require(proof["upstream"] == "febf821b4fd16f0f3168cd770b911662d2f5b6cc", "Wrong upstream revision")
        require(proof["inputsSha256"] == digest(directory / "reference-inputs.json"), "Reference input digest mismatch")
        for row in proof["cases"]:
            case = row["id"]
            if selected and case not in selected:
                continue
            require(case not in seen, f"Duplicate reference {case}")
            invisible = case in invisible_cases
            if invisible:
                require(row.get("passed") is False and row.get("error") == case + " has no isolated color contribution"
                        and row["receipt"]["colorDraws"] > 0 and row["receipt"]["changedPixels"] == 0,
                        f"{case} did not reproduce the specified old visibility defect")
            else:
                require(row.get("passed"), f"Missing successful old capture for {case}")
            require(case in candidates, f"Missing successful candidate capture for {case}")
            require(candidates[case][1]["browser"] == proof["browser"], f"{case} Chromium version mismatch")
            seen.add(case)
            result = compare(directory, row, candidates[case], manifest, args.output, invisible, args.require_framebuffer)
            if archive:
                require(result["rendererSha256"] == archive["digest"], "Captured a different renderer package")
                if row["kind"] == "species":
                    result["verifiedTextures"] = compare_species_textures(row, candidates[case][3], archive)
            rows.append(result)
    require(rows and (not selected or selected == seen) and invisible_cases <= seen, "Incomplete requested matrix")
    (args.output / "comparison.json").write_text(json.dumps(rows, indent=2) + "\n")
    lines = [
        "# SeedThree 同输入画面对照", "",
        "原始栅格逐像素比较，两端使用相同 Chromium、GLB 摘要、primitive、配置、相机、环境和画布尺寸。"
        "RGB8 误差范围为 0–255，目标区域由旧版在原位隐藏被测层后实际改变的像素确定。"
        "Playwright 向外取整产生的单行或单列纯白页面边缘经过核实后裁掉，原图尺寸和裁切坐标可从原件与 JSON 复查。"
        "每张并排图依次为旧渲染器、冻结包和放大四倍的最大 RGB 通道绝对差。", "",
        "| 场景 | 不同像素 | 最大通道差 >8 | 最大通道差 >32 | 全帧 RGB 平均绝对差 | 旧目标区 RGB 平均绝对差 | 旧 / 新目标像素 |",
        "| --- | ---: | ---: | ---: | ---: | ---: | ---: |",
    ]
    for row in rows:
        target_error = row["oldTargetMeanAbsoluteRGB8"] if row["oldTargetPixels"] else "旧版无可见像素"
        lines.append(f"| [{row['id']}]({row['id']}.png) | {row['changedPixels']}/{row['pixels']} | "
                     f"{row['above8']} | {row['above32']} | {row['meanAbsoluteRGB8']} | "
                     f"{target_error} | {row['oldTargetPixels']} / {row['candidateTargetPixels']} |")
    (args.output / "comparison.md").write_text("\n".join(lines) + "\n")
    print(f"{len(rows)} registered image pairs in {args.output}")


if __name__ == "__main__":
    main()
