#!/usr/bin/env python3
"""Audit normal Wing Rivals Chrome traces; trim two seconds at both capture edges.
Presentation events are Chrome trace evidence, not external display measurements.
"""
import collections
import gzip
import json
import math
import sys
from pathlib import Path

def stats(values):
    ordered = sorted(values)
    return {'count': len(values), 'sumMs': sum(values), 'p50Ms': ordered[len(ordered)//2] if ordered else None,
            'p99Ms': ordered[min(len(ordered)-1, math.floor(len(ordered)*.99))] if ordered else None,
            'maxMs': max(values, default=None)}

def summarize(filename):
    with gzip.open(filename, 'rt') as handle:
        trace = json.load(handle)
    events = trace['traceEvents']
    starts = [e for e in events if e['name'] == 'TracingStartedInBrowser']
    frames = [f for e in starts for f in e['args']['data']['frames'] if '127.0.0.1:5173/' in f['url']]
    assert len({(f['frame'], f['processId']) for f in frames}) == 1, 'Expected one local game renderer'
    pid = frames[0]['processId']
    raf = sorted((e for e in events if e['pid'] == pid and e['name'] == 'FireAnimationFrame'), key=lambda e:e['ts'])
    assert len(raf) > 100
    lo, hi = raf[0]['ts'] + 2_000_000, raf[-1]['ts'] - 2_000_000
    assert hi-lo > 10_000_000, 'Capture too short'
    selected = [e for e in events if e['pid'] == pid and lo <= e['ts'] <= hi]
    output = {'file': Path(filename).name, 'url': frames[0]['url'], 'rendererPid': pid,
              'windowStartTraceUs': lo, 'windowEndTraceUs': hi, 'windowSeconds': (hi-lo)/1e6,
              'measurement': 'Chrome renderer callback/compositor/presentation trace; not external displayed FPS'}
    for name in ['BeginFrame', 'FireAnimationFrame', 'DrawFrame', 'AnimationFrame::Presentation']:
        rows = sorted((e for e in selected if e['name'] == name), key=lambda e:e['ts'])
        intervals = [(b['ts']-a['ts'])/1000 for a,b in zip(rows, rows[1:])]
        output[name] = {'events': len(rows), 'ratePerSecond': len(intervals)*1000/sum(intervals) if intervals else None,
                        'intervals': stats(intervals), 'over33_333Ms': sum(x>1000/30 for x in intervals)}
        if name == 'FireAnimationFrame':
            output[name]['callbackDuration'] = stats([e['dur']/1000 for e in rows])
    output['gc'] = {name: stats([e['dur']/1000 for e in selected if e['name']==name and 'dur' in e]) for name in ['MinorGC','MajorGC']}
    output['compositorReporterStates'] = dict(collections.Counter(e['args']['frame_reporter']['state'] for e in selected if e['name']=='PipelineReporter' and e['ph']=='b'))
    # CPU samples are estimates. Count each function name once per stack, avoiding recursive inflation.
    chunks = [e for e in events if e['pid']==pid and e['name']=='ProfileChunk']
    groups = collections.defaultdict(dict)
    for e in chunks:
        key = (e['tid'], e.get('id', json.dumps(e.get('id2'))))
        groups[key].update({n['id']: n for n in e['args']['data'].get('cpuProfile',{}).get('nodes',[])})
    self_time, inclusive = collections.Counter(), collections.Counter()
    negative_deltas = []
    # Chunks can span the window boundary: include all capture CPU samples and label separately.
    for e in chunks:
        nodes = groups[(e['tid'], e.get('id', json.dumps(e.get('id2'))))]
        data = e['args']['data']; profile = data.get('cpuProfile', {})
        for node_id, delta in zip(profile.get('samples', []), data.get('timeDeltas', [])):
            if delta < 0: negative_deltas.append(delta)
            # Use counts, not reconstructed time: V8 includes out-of-order sample timestamps.
            ms = 1
            self_time[nodes.get(node_id,{}).get('callFrame',{}).get('functionName','?')] += ms
            visited, names = set(), set()
            while node_id in nodes and node_id not in visited:
                visited.add(node_id); node = nodes[node_id]
                names.add(node['callFrame'].get('functionName','')); node_id=node.get('parent')
            for name in names: inclusive[name] += ms
    output['wholeCaptureCpuSamples'] = {'negativeSampleDeltaCount': len(negative_deltas), 'samples': sum(self_time.values()), 'idleSamples': self_time.get('(idle)',0),
        'topSelfSampleCounts': self_time.most_common(15), 'topInclusiveSampleCounts': inclusive.most_common(30),
        'note': 'Sample counts across entire capture, not trimmed window or CPU durations; inclusive rows overlap'}
    return output

if __name__ == '__main__':
    assert len(sys.argv)>1, 'Pass saved .json.gz traces'
    print(json.dumps({'samples':[summarize(p) for p in sys.argv[1:]]},indent=2))
