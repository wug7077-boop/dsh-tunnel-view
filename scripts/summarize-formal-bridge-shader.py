"""Verify captured formal frames, then summarize the alternating GPU timer queries."""
import argparse
import hashlib
import json
import statistics
from pathlib import Path

import numpy as np
from PIL import Image


def distribution(values):
    return {"count": len(values), "min": min(values), "median": statistics.median(values), "max": max(values)}


def summarize(reports):
    metrics = {key: {"colorMs": [], "depthMs": [], "colorOverDepth": []} for key in "AB"}
    rounds, unique_images = [], set()
    reference = None
    expected_inputs = None
    for path in reports:
        report = json.loads(path.read_text())
        assert report["success"] and report["order"] == "".join(run["variant"] for run in report["runs"])
        for run in report["runs"]:
            key = run["variant"]
            inputs = [run["input"][field] for field in ("geometrySha", "vegetationSha", "baselineSha")]
            if expected_inputs is None:
                expected_inputs = inputs
            assert inputs == expected_inputs and run["view"]["mounted"] == 3675
            assert not run["timing"]["lost"] and not run["errors"] and len(run["timing"]["frames"]) == 3
            assert run["delivered"] == {"status": 200, "sha": report["artifacts"][key]["moduleSha"]}
            png = path.parent / run["image"]["name"]
            digest = hashlib.sha256(png.read_bytes()).hexdigest()
            assert digest == run["image"]["sha"]
            unique_images.add(digest)
            with Image.open(png) as image:
                rgba = np.asarray(image.convert("RGBA"), dtype=np.int16)
            assert rgba.shape == (805, 1424, 4)
            if reference is None:
                reference = rgba
            pixels = int(np.any(rgba != reference, axis=2).sum())
            color, depth = [], []
            for frame in run["timing"]["frames"]:
                assert not frame["disjoint"] and len(frame["counts"]) == 4
                assert all(count == {"calls": 64, "indices": 228966} for count in frame["counts"].values())
                ms = frame["ms"]
                color.append(ms["offscreen/color"] + ms["main/color"])
                depth.append(ms["offscreen/depth"] + ms["main/depth"])
            metrics[key]["colorMs"].extend(color)
            metrics[key]["depthMs"].extend(depth)
            metrics[key]["colorOverDepth"].extend(c/d for c,d in zip(color,depth))
            rounds.append({"order": report["order"], "run": run["index"], "variant": key,
                           "colorMedianMs": statistics.median(color), "depthMedianMs": statistics.median(depth),
                           "mismatchingPixels": pixels, "maxChannelDifference": int(np.max(np.abs(rgba-reference)))})
    return {"variantFrames": {key: {metric: distribution(values) for metric, values in group.items()}
                              for key, group in metrics.items()},
            "pngSha256": sorted(unique_images), "rounds": rounds}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("reports", nargs="+", type=Path)
    parser.add_argument("--output", type=Path, required=True)
    args = parser.parse_args()
    args.output.write_text(json.dumps(summarize(args.reports), indent=2) + "\n")
