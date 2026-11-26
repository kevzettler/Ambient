#!/usr/bin/env python3
"""Validate and summarize matched fixture exports; callback diagnostics, not presentation."""
import json
import math
import sys
from pathlib import Path

def summarize(filename):
    data = json.loads(Path(filename).read_text())
    if data.get('fixture') != 'static-cubes-native-hud-v1':
        raise ValueError(f'{filename}: incompatible fixture')
    rows = []
    for result in data['samples']:
        stats = result.get('stats', result)
        if not 14.5 <= stats['seconds'] <= 15.5:
            raise ValueError(f'{filename}: invalid duration')
        intervals = stats['execution']['samplesMs']
        cpu = stats['callbackCpu']['samplesMs']
        if len(intervals) != stats['frames'] + stats.get('skipped', 0) - 1 or len(cpu) != len(intervals) + 1:
            raise ValueError(f'{filename}: incomplete histories')
        if not all(math.isfinite(x) and x >= 0 for x in intervals + cpu):
            raise ValueError(f'{filename}: invalid sample')
        present_calls = stats.get('presentCalls', stats['frames'])
        rows.append(dict(file=Path(filename).name, pipeline=data['pipeline'], frames=stats['frames'],
            presentCalls=present_calls, seconds=stats['seconds'], callbackHz=1000*len(intervals)/sum(intervals),
            executionP99Ms=stats['execution']['p99'], executionMaxMs=max(intervals), cpuP99Ms=stats['callbackCpu']['p99'],
            over16_667=sum(x>1000/60 for x in intervals), over17_667=sum(x>1000/60+1 for x in intervals),
            over33_333=sum(x>1000/30 for x in intervals)))
    return (data['fixture'], data['roots'], data['dimensions'], data['devicePixelRatio'], data['userAgent']), rows

if __name__ == '__main__':
    expected = None
    all_rows = []
    for filename in sys.argv[1:]:
        contract, rows = summarize(filename)
        if expected is not None and contract != expected:
            raise ValueError(f'{filename}: content/resolution/browser mismatch')
        expected = contract
        all_rows.extend(rows)
    if not all_rows:
        raise SystemExit('Usage: compare-matched.py EXPORT.json [...]')
    print(json.dumps(dict(contract=expected, measurement='callback timing; presentation unmeasured', samples=all_rows), indent=2))
