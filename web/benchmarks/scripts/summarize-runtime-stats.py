#!/usr/bin/env python3
"""Validate stats.js/runtime histories without trusting precomputed FPS values."""
import json, math, sys
from pathlib import Path
x=json.loads(Path(sys.argv[1]).read_text())
assert x['measurement'].startswith('actual outer App present()')
rows=[]
fixed_reference=None
for r in x['results']:
    times=r['timestampsMs']; counts=r['gameSubmissionCounts']; seconds=r['seconds']
    assert 14.5 <= seconds <= 15.5 and len(times)==len(counts)==r['presentCalls']
    assert all(math.isfinite(t) for t in times) and all(b>a for a,b in zip(times,times[1:]))
    prior=r['initialGameSubmissions']; game_times=[]
    for t,c in zip(times,counts):
        assert c-prior in (0,1), 'Coalesced or nonmonotonic game submissions'
        if c>prior:game_times.append(t)
        prior=c
    assert counts[-1]-r['initialGameSubmissions']==r['gameRenderSubmissions']
    for values,prefix in [(times,''),(game_times,'game')]:
        intervals=[b-a for a,b in zip(values,values[1:])]
        field='intervalsMs' if not prefix else 'gameIntervalsMs'
        assert intervals==r[field] and intervals
        ordered=sorted(intervals)
        assert r['p99Ms' if not prefix else 'gameP99Ms']==ordered[math.floor(len(ordered)*.99)]
        assert r['maxMs' if not prefix else 'gameMaxMs']==max(intervals)
        assert r['over33_333Ms' if not prefix else 'gameOver33_333Ms']==sum(t>1000/30 for t in intervals)
    assert abs(r['gameRendersPerSecond']-r['gameRenderSubmissions']/seconds)<1e-9
    assert abs(r['presentCallsPerSecond']-r['presentCalls']/seconds)<1e-9
    if x['schemaVersion'] >= 2:
        assert r['shadowCascades'] in (0,5)
        assert r['captureKind'] in ('fixed','gameplay')
        assert len(r['viewStart'])==len(r['viewEnd'])==16
        assert all(math.isfinite(v) for v in r['viewStart']+r['viewEnd'])
        if r['captureKind']=='fixed':
            if fixed_reference is None: fixed_reference=r['viewStart']
            assert max(abs(a-b) for a,b in zip(r['viewStart'],r['viewEnd']))<1e-5, 'Camera moved during fixed-view capture'
            assert max(abs(a-b) for a,b in zip(fixed_reference,r['viewStart']))<1e-5, 'Unmatched fixed-view cameras'
    rows.append({k:r[k] for k in ['graphVisible','seconds','dimensions','gameRenderSubmissions','gameRendersPerSecond','presentCallsPerSecond','gameP99Ms','gameMaxMs','gameOver33_333Ms']})
    if x['schemaVersion'] >= 2:
        row=rows[-1]
        row.update({k:r[k] for k in ['captureKind','shadowCascades','viewStart','viewEnd']})
        runs=[]; repeat=0; previous=r['initialGameSubmissions']
        for count in counts:
            if count==previous: repeat+=1
            else:
                if repeat:runs.append(repeat)
                repeat=0
            previous=count
        if repeat:runs.append(repeat)
        row['outerPresentsWithoutNewGameSubmission']=r['presentCalls']-r['gameRenderSubmissions']
        row['consecutiveRepeatRuns']=runs
    if x['schemaVersion'] >= 3:
        start,end=r['networkStart'],r['networkEnd']
        assert len(start)==len(end)==6
        assert start[0] == end[0] and start[1] == end[1], 'Policy changed mid-capture'
        assert start[5] == end[5] == 1, 'Connection not open at capture boundaries'
        assert end[3]>start[3] and 0<=end[4]<1000, 'Replication not fresh at capture end'
        skip_counts=r['deliberateSkipCounts']
        assert len(skip_counts)==len(counts)
        assert skip_counts[-1]-r['initialDeliberateSkips']==r['deliberateSkips']
        assert r['deliberateSkips']==r['presentCalls']-r['gameRenderSubmissions'], 'Unexplained missing game renders'
        previous_skip=r['initialDeliberateSkips']; previous_game=r['initialGameSubmissions']
        for game,skip in zip(counts,skip_counts):
            assert skip-previous_skip in (0,1)
            assert (game-previous_game)+(skip-previous_skip)==1, 'Frame neither rendered nor deliberately skipped'
            previous_skip,previous_game=skip,game
        if not start[0]:assert r['deliberateSkips']==0
        rows[-1].update(frameSkippingEnabled=bool(start[0]), deliberateSkips=r['deliberateSkips'],
                        replicatedUpdates=end[3]-start[3], lastUpdateAgeMs=end[4], connectionOpenAtBoundaries=True)
print(json.dumps({'measurement':x['measurement'],'userAgent':x['userAgent'],'samples':rows},indent=2))
