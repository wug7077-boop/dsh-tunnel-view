"""Check native draw evidence for the two renderer fixes against the pinned legacy scene."""

import argparse
import hashlib
import json
from pathlib import Path

import numpy as np
from PIL import Image


def require(condition, message):
    if not condition:
        raise ValueError(message)


def load(directory, file, case):
    report = json.loads((directory / file).read_text())
    return next(row for row in report["cases"] if row["id"] == case)


def pixels(a, b):
    with Image.open(a) as first, Image.open(b) as second:
        require(first.size == second.size == (401, 320), "Expected native 401×320 buffers")
        return int(np.any(np.asarray(first.convert("RGB")) != np.asarray(second.convert("RGB")), axis=2).sum())


def saguaro(legacy, before, after):
    first = load(before, "report.json", "saguaro")
    final = load(after, "report.json", "saguaro")
    require(first["passed"] is False and final["passed"], "Both the defect and its repair must be observed")
    require([b["indices"] for b in first["geometry"]["buckets"]] == [12096], "Expected the original spine-only draw")
    parts = final["geometry"]["buckets"]
    require([(b["count"], b["indices"]) for b in parts] == [(48, 29184), (48, 12096)], "Missing compound parts")
    for part, texture in zip(parts, ["bark/saguaro_skin_albedo.png", "leaves/saguaro_spines_albedo.png"]):
        require(part["materials"][0]["map"].endswith("/" + texture), "Wrong material assigned to a cactus part")
    require(parts[0]["materials"][0]["alphaTest"] == 0 < parts[1]["materials"][0]["alphaTest"], "Wrong cutout")
    result = {}
    for pose in ["fixed", "local"]:
        old_dir = legacy / ("saguaro-" + pose)
        old = load(old_dir, "legacy.json", "saguaro")
        frame = (first["snapshot"]["pose"] if pose == "fixed" else first["geometry"]["focus"])
        next_frame = (final["snapshot"]["pose"] if pose == "fixed" else final["geometry"]["focus"])
        for key in ("eye", "fov", "target"):
            field = "center" if pose == "local" and key == "target" else key
            require(old["view"][key] == frame[field] == next_frame[field], pose + " camera mismatch")
        old_on, old_off = old_dir / "saguaro.png", old_dir / "saguaro-hidden.png"
        prefix = "saguaro-" + pose
        original = pixels(old_on, old_off)
        repaired = pixels(after / (prefix + "-on.png"), after / (prefix + "-off.png"))
        require(original == first["geometry"]["pairs"][pose]["changedPixels"] == old["receipt"]["changedPixels"],
                "Legacy visibility receipt mismatch")
        require(repaired == final["geometry"]["pairs"][pose]["changedPixels"] and repaired > original,
                "New visibility receipt mismatch")
        for layer, src in (("on", old_on), ("off", old_off)):
            require(pixels(src, before / (prefix + "-" + layer + ".png")) == 0, "Initial package differs from legacy")
        result[pose] = {"legacyTargetPixels": original, "initialTargetPixels": original, "finalTargetPixels": repaired,
                        "legacyVsFinalFramePixels": pixels(old_on, after / (prefix + "-on.png")),
                        "legacyVsFinalTargetHiddenPixels": pixels(old_off, after / (prefix + "-off.png"))}
    return {"views": result, "finalParts": [{k: b[k] for k in ("count", "vertices", "indices", "visibleInFrustum")}
                                            for b in parts]}


def outer_ring(legacy, before, after):
    old = load(legacy / "outer-draw", "legacy.json", "outer-standard")
    old_png = legacy / "outer-draw" / "outer-standard.png"
    original = load(before, "report.json", "outer-standard")["sun"]
    final = load(after, "report.json", "outer-standard")["lightingIsolation"]
    old_draws = [row for row in old["receipt"]["sunlightDraws"] if "uVariantIndex" in row]
    # The same layer also submits its empty old far-card pool on this renderer.
    require(len(old_draws) == 4, "Expected all four original outer-ring draws")
    old_intensities = [draw["gpu"]["uSunIntensity"] for draw in old_draws]
    require(all(row["count"] == 71 for row in old_draws) and len(set(old_intensities)) == 1 and old_intensities[0] > 0, "Unlit legacy reference")
    lit = old_intensities[0]
    require(np.allclose(original["hostSun"]["direction"], old["view"]["hostSun"]["direction"], rtol=0, atol=1e-14)
            and original["hostSun"]["intensity"] == old["view"]["hostSun"]["intensity"]
            and original["hostSun"]["color"] == old["view"]["hostSun"]["colorLinear"], "Host sun mismatch")
    def verify_draws(draws, intensity):
        require(len(draws) == 4 and all(draw["rows"] == 71 and draw["gpu"]["uSunIntensity"] == intensity
                                        for draw in draws), "Outer draw count, placements or GPU sun mismatch")
    stages = {}
    for name, intensity in (("original", 0), ("registered", lit), ("restored", 0)):
        verify_draws(original["frames"][name], intensity)
        stages[name] = pixels(old_png, before / ("outer-standard-sun-" + name + ".png"))
    require(stages["registered"] == 0 < stages["original"] == stages["restored"], "Sun isolation mismatch")
    final_stages = {}
    for name in ("draft-lit", "saved-lit", "draft-unlit", "saved-while-draft-unlit", "draft-relit", "saved-after-draft-relit"):
        item = final[name]
        require(item["registrations"] == 0 and item["quality"] == "standard", "Unexpected private environment or quality")
        verify_draws(item["frames"]["original"], 0 if name == "draft-unlit" else lit)
        final_stages[name] = pixels(old_png, after / ("outer-standard-" + name + ".png"))
    # Turning off the host sun affects the lit terrain as well as the card shader.
    require(final_stages["draft-unlit"] > 0 and all(value == 0 for name, value in final_stages.items()
            if name != "draft-unlit"), "Draft / saved lighting leaked between views")
    require(pixels(old_png, after / "outer-standard-buffer.png") == 0, "Final public-host buffer differs from legacy")
    return {"legacyGpuSunIntensity": old_intensities, "initialPixelsAgainstLegacy": stages,
            "finalPixelsAgainstLegacy": final_stages}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    for key in ("legacy", "saguaro-before", "saguaro-after", "outer-before", "outer-after", "output"):
        parser.add_argument("--" + key, required=True, type=Path)
    args = parser.parse_args()
    reports = [p / "report.json" for p in (args.saguaro_before, args.saguaro_after, args.outer_before, args.outer_after)]
    result = {"reports": {str(p): hashlib.sha256(p.read_bytes()).hexdigest() for p in reports},
              "saguaro": saguaro(args.legacy, args.saguaro_before, args.saguaro_after),
              "outer": outer_ring(args.legacy, args.outer_before, args.outer_after)}
    args.output.write_text(json.dumps(result, indent=2) + "\n")


if __name__ == "__main__":
    main()
