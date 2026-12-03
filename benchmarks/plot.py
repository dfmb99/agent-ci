"""Plot local AgentCI timing from the benchmark's results.json."""

import argparse
import json
from pathlib import Path

import matplotlib.pyplot as plt


def panel(axis, samples, scenarios, title):
    values = [[row["ms"] for row in samples if row["scenario"] == key] for key, _ in scenarios]
    if any(not series for series in values):
        raise ValueError(f"{title} needs all scenarios. Run the full benchmark first.")
    axis.boxplot(values, tick_labels=[label for _, label in scenarios], showmeans=False)
    axis.set_title(title, loc="left")
    axis.set_ylabel("Time (ms)")
    axis.grid(axis="y", alpha=0.25)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("results", type=Path)
    parser.add_argument("output", type=Path)
    args = parser.parse_args()
    with args.results.open(encoding="utf-8") as source:
        report = json.load(source)
    samples = report["samples"]
    figure, axes = plt.subplots(2, 2, layout="constrained", figsize=(10, 6))
    panel(axes[0, 0], samples, [("parallel/1", "1 slot"), ("parallel/4", "4 slots")],
          "Four independent jobs")
    panel(axes[0, 1], samples, [("cache/cold", "Cold"), ("cache/warm", "Warm")],
          "Offline dependency preparation")
    for axis, kind, title in [(axes[1, 0], "submit", "Submit"), (axes[1, 1], "status", "Status")]:
        panel(axis, samples, [(f"{kind}/{count}", str(count)) for count in (1, 10, 50)], title)
        axis.set_xlabel("Concurrent clients")
    figure.suptitle("AgentCI local workload timings", fontsize=15, fontweight="bold")
    figure.savefig(args.output)


if __name__ == "__main__":
    main()
