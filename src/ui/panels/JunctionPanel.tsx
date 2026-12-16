import { useMemo } from 'react';
import { buildJunctionShapes, ghostRoadId, junctionArms, type JunctionArm } from '../../core/network/junctionGeometry';
import { signalStages, turnOf, type Turn } from '../../core/network/junctionTurns';
import { DEFAULT_GREEN, DEFAULT_SIGNALS, SIGNAL_AMBER, turnKey, type Junction, type JunctionControl, type RoadClass, type SignalTimings } from '../../core/types';
import { ROAD_CLASS_LABELS, ROAD_CLASS_ORDER } from '../../core/roadPresets';
import { junctionToBridge, scheduleRoundaboutArms } from '../../map/designOps';
import { getMapController } from '../../map/mapRegistry';
import { selectRoads, useAppStore } from '../../state/store';
import { Check, Field, NumberInput, Segmented } from '../fields';

const CONTROL_OPTIONS: { value: JunctionControl; label: string; title: string }[] = [
  { value: 'priority', label: 'Priority', title: 'Give-way junction: minor roads yield to the major road' },
  { value: 'signals', label: 'Signals', title: 'Traffic-light controlled junction with stop lines' },
  { value: 'roundabout', label: 'Roundabout', title: 'Circulating carriageway around a central island' },
  { value: 'mini-roundabout', label: 'Mini', title: 'Mini roundabout with a painted island' },
];

export function JunctionPanel({ junction: j }: { junction: Junction }) {
  const roads = useAppStore(selectRoads);
  const update = useAppStore((s) => s.updateJunction);
  const del = useAppStore((s) => s.deleteJunction);
  const set = (patch: Partial<Junction>, key?: string) => update(j.id, patch, key);

  // All arms (including excluded ones, so they can be re-included) and the live corners.
  const allArms = useMemo(() => junctionArms({ ...j, excludedArms: [] }, roads), [j, roads]);
  const shapes = useMemo(() => buildJunctionShapes(j, junctionArms(j, roads)), [j, roads]);
  const roundabout = j.control === 'roundabout' || j.control === 'mini-roundabout';

  // Real roads running across a roundabout's circle join it (picked up from the map data).
  const recapture = () => {
    const map = getMapController()?.map;
    if (map) scheduleRoundaboutArms(map, j.id);
  };

  const toggleArm = (id: string, include: boolean) =>
    set({ excludedArms: include ? j.excludedArms.filter((x) => x !== id) : [...j.excludedArms, id] });
  const setCorner = (key: string, r: number | null) => {
    const cornerRadii = { ...j.cornerRadii };
    if (r === null) delete cornerRadii[key];
    else cornerRadii[key] = r;
    set({ cornerRadii }, `corner:${key}`);
  };

  return (
    <div className="panel-content" data-testid="junction-panel">
      <div className="panel-head"><h2>Junction</h2></div>
      <Field label="Name">
        <input data-testid="junction-name" value={j.name} placeholder="e.g. Gravelly Hill Interchange" onChange={(e) => set({ name: e.target.value }, 'name')} />
      </Field>
      <Field label="Control">
        <Segmented<JunctionControl> testId="junction-control" value={j.control} options={CONTROL_OPTIONS} onChange={(control) => {
          const patch: Partial<Junction> = { control };
          if (control === 'mini-roundabout') patch.roundaboutRadius = Math.min(j.roundaboutRadius, 12);
          if (control === 'mini-roundabout') patch.islandRadius = Math.min(j.islandRadius, 2);
          if (control === 'roundabout' && j.roundaboutRadius < 14) { patch.roundaboutRadius = 18; patch.islandRadius = 9; }
          set(patch);
          recapture();
        }} />
      </Field>

      {roundabout && (
        <div className="grid2">
          <Field label="Outer radius">
            <NumberInput testId="junction-rb-radius" value={j.roundaboutRadius} min={4} max={150} step={0.5} unit="m"
              onChange={(v) => { set({ roundaboutRadius: v, islandRadius: Math.min(j.islandRadius, v - 3) }, 'rbRadius'); recapture(); }} />
          </Field>
          <Field label="Island radius">
            <NumberInput testId="junction-island-radius" value={j.islandRadius} min={0.5} max={Math.max(1, j.roundaboutRadius - 3)} step={0.5} unit="m"
              onChange={(v) => set({ islandRadius: v }, 'islandRadius')} />
          </Field>
        </div>
      )}
      {j.control === 'roundabout' && (
        <Check testId="junction-overhead" checked={!!j.overhead} onChange={(v) => {
          // Overhead: off the road beneath (its real arms go); back on the ground: everything across it joins again.
          set(v ? { overhead: true, osmArms: [] } : { overhead: undefined });
          if (!v) recapture();
        }}>
          Overhead (on a bridge over the road beneath)
        </Check>
      )}
      {j.control === 'roundabout' && (
        <Field label="Road class of the ring">
          <select data-testid="junction-ring-class" value={j.ringClass ?? 'auto'}
            onChange={(e) => set({ ringClass: e.target.value === 'auto' ? undefined : e.target.value as RoadClass })}>
            <option value="auto">Same as the roads joining it</option>
            {ROAD_CLASS_ORDER.map((c) => <option key={c} value={c}>{ROAD_CLASS_LABELS[c]}</option>)}
          </select>
        </Field>
      )}
      {j.control === 'roundabout' && j.overhead && (
        <Check testId="junction-island-grass" checked={j.island !== 'open'} onChange={(v) => set({ island: v ? undefined : 'open' })}>
          Grass island in the middle (off: open, the road beneath shows through)
        </Check>
      )}

      {j.control === 'priority' && (
        <Check testId="junction-ghost-island" checked={!!j.ghostIsland} onChange={(v) => set({ ghostIsland: v || undefined })}>
          Ghost island (main road widens with right-turn lanes){j.ghostIsland && !ghostRoadId(j, shapes.arms, roads) ? ' – needs a single two-way main road through the junction' : ''}
        </Check>
      )}

      <Check testId="junction-markings" checked={j.markings} onChange={(markings) => set({ markings })}>
        Road markings ({j.control === 'signals' ? 'stop lines' : 'give-way lines'})
      </Check>

      {(j.control === 'priority' || j.control === 'signals') && <TurnsSection j={j} arms={shapes.arms} set={set} />}
      {j.control === 'signals' && <SignalsSection j={j} arms={shapes.arms} set={set} />}

      {shapes.corners.length > 0 && (
        <>
          <div className="group-title">Corners</div>
          <ul className="corner-list">
            {shapes.corners.map((c) => {
              const own = j.cornerRadii[c.key];
              return (
                <li key={c.key} data-testid="junction-corner">
                  <span className="corner-label" title={c.armA === c.armB ? undefined : `${c.armA.label} → ${c.armB.label}`}>
                    {c.armA === c.armB ? (
                      <>{c.armA.label} <span className="dim">{c.key.endsWith('|L') ? 'left flare' : 'right flare'} · {Math.round(bearingOf(c.armA.dir))}°</span></>
                    ) : (
                      <>{c.armA.label} <span className="dim">↔</span> {c.armB.label}</>
                    )}
                    {c.radius + 0.05 < (own ?? j.cornerRadius) && <span className="dim"> (limited to {c.radius.toFixed(1)} m)</span>}
                  </span>
                  <NumberInput value={own ?? j.cornerRadius} min={0} max={80} step={0.5} unit="m" onChange={(v) => setCorner(c.key, v)} />
                  <button className="btn small" disabled={own === undefined} title="Use the junction default" onClick={() => setCorner(c.key, null)}>↺</button>
                </li>
              );
            })}
          </ul>
        </>
      )}

      <div className="group-title">Connected roads</div>
      {allArms.length === 0 && <p className="help subtle">No roads meet here yet. Draw roads ending on the junction to connect them.</p>}
      <ul className="arm-list">
        {allArms.map((a) => (
          <li key={a.id}>
            <Check checked={!j.excludedArms.includes(a.id)} onChange={(v) => toggleArm(a.id, v)} testId="junction-arm">
              <span className="swatch" style={{ background: a.osm ? '#9ca3af' : a.colour }} />
              {a.label}
              <span className="dim">{a.osm ? ' · existing' : ''} · {Math.round(bearingOf(a.dir))}°</span>
            </Check>
          </li>
        ))}
      </ul>
      <p className="help subtle">Untick a road to let it pass by without joining the junction.</p>

      <div className="panel-actions wrap">
        <button className="btn" onClick={() => getMapController()?.flyTo(j.position, 19)}>Zoom to</button>
        <button className="btn" data-testid="junction-to-bridge" title="Carry the main road over the others instead of meeting them"
          onClick={() => { const c = getMapController(); if (c) junctionToBridge(c.map, j.id); }}>
          Make bridge
        </button>
        <button className="btn danger" data-testid="delete-junction" onClick={() => del(j.id)}>Delete</button>
      </div>
    </div>
  );
}

const bearingOf = (d: [number, number]) => ((Math.atan2(d[0], d[1]) * 180) / Math.PI + 360) % 360;

const TURN_ARROW: Record<Turn, string> = { left: '↰', ahead: '↑', right: '↱' };

const TURN_ORDER: Record<Turn, number> = { left: 0, ahead: 1, right: 2 };

function TurnsSection({ j, arms, set }: { j: Junction; arms: JunctionArm[]; set: (p: Partial<Junction>, key?: string) => void }) {
  const banned = new Set(j.bannedTurns ?? []);
  const toggle = (key: string) => {
    const next = new Set(banned);
    if (next.has(key)) next.delete(key); else next.add(key);
    set({ bannedTurns: next.size ? [...next] : undefined });
  };
  const from = arms.filter((a) => a.inbound);
  if (arms.length < 3 || !from.length) return null;
  return (
    <>
      <div className="group-title">Turns</div>
      <ul className="turn-list" data-testid="junction-turns">
        {from.map((a) => {
          const exits = arms.filter((b) => b !== a && b.outbound).map((b) => ({ b, turn: turnOf(a, b) }))
            .sort((x, y) => TURN_ORDER[x.turn] - TURN_ORDER[y.turn]);
          const allBanned = exits.length > 0 && exits.every(({ b }) => banned.has(turnKey(a.id, b.id)));
          return (
            <li key={a.id}>
              <div className="turn-from">From {a.label} <span className="dim">· {Math.round(bearingOf(a.dir))}°</span></div>
              <div className="turn-chips">
                {exits.map(({ b, turn }) => {
                  const key = turnKey(a.id, b.id);
                  const no = banned.has(key);
                  return (
                    <button key={b.id} className={`turn-chip${no ? ' banned' : ''}`} data-testid={`turn-${a.id}-${b.id}`} aria-pressed={!no}
                      title={`${no ? 'No' : 'Allowed:'} ${turn === 'ahead' ? 'straight on' : `${turn} turn`} into ${b.label} (click to ${no ? 'allow' : 'prohibit'})`}
                      onClick={() => toggle(key)}>
                      <span className="turn-arrow">{TURN_ARROW[turn]}</span> {turn === 'ahead' ? 'Ahead' : turn === 'left' ? 'Left' : 'Right'}
                      <span className="dim"> · {b.label}</span>
                    </button>
                  );
                })}
              </div>
              {allBanned && <p className="help warn" data-testid="turn-dead-end">Every exit from here is prohibited: traffic on {a.label} can't get through.</p>}
            </li>
          );
        })}
      </ul>
      <p className="help subtle">Click a movement to prohibit it ("No right turn"). Traffic re-routes round it.</p>
    </>
  );
}

function SignalsSection({ j, arms, set }: { j: Junction; arms: JunctionArm[]; set: (p: Partial<Junction>, key?: string) => void }) {
  const sig = j.signals ?? DEFAULT_SIGNALS;
  const change = (patch: Partial<SignalTimings>, key?: string) => set({ signals: { ...sig, ...patch } }, key);
  const stages = signalStages(arms, sig.phasing);
  const greenOf = (a: JunctionArm) => sig.green[a.id] ?? DEFAULT_GREEN;
  const cycle = stages.reduce((t, st) => t + Math.max(...st.map(greenOf)) + SIGNAL_AMBER + sig.allRed, 0);
  const setGreen = (id: string, v: number) => change({ green: { ...sig.green, [id]: v } }, `green:${id}`);
  const custom = j.signals !== undefined && JSON.stringify(j.signals) !== JSON.stringify(DEFAULT_SIGNALS);
  return (
    <>
      <div className="group-title">Traffic lights</div>
      <Field label="Stages">
        <Segmented<SignalTimings['phasing']> testId="signal-phasing" value={sig.phasing} onChange={(phasing) => change({ phasing })} options={[
          { value: 'opposite', label: 'Opposite together', title: 'Opposite approaches get green at the same time' },
          { value: 'each', label: 'One at a time', title: 'Each approach gets its own green (no opposing traffic)' },
        ]} />
      </Field>
      <ul className="signal-list" data-testid="signal-greens">
        {stages.map((st, i) => (
          <li key={st.map((a) => a.id).join('+')}>
            <div className="dim signal-stage">Stage {i + 1}</div>
            {st.map((a) => (
              <div key={a.id} className="signal-arm">
                <span className="signal-arm-label">{a.label} <span className="dim">· {Math.round(bearingOf(a.dir))}°</span></span>
                <NumberInput testId={`signal-green-${a.id}`} value={greenOf(a)} min={5} max={90} step={1} unit="s" onChange={(v) => setGreen(a.id, v)} />
              </div>
            ))}
          </li>
        ))}
      </ul>
      <div className="grid2">
        <Field label="All-red between stages">
          <NumberInput testId="signal-all-red" value={sig.allRed} min={0} max={8} step={1} unit="s" onChange={(allRed) => change({ allRed }, 'allRed')} />
        </Field>
        <Field label="Cycle">
          <div className="signal-cycle" data-testid="signal-cycle">{cycle} s</div>
        </Field>
      </div>
      <p className="help subtle">
        Each stage: green, {SIGNAL_AMBER} s amber, then all-red. {sig.phasing === 'opposite' && stages.some((s) => s.length > 1) ? 'Opposite roads share a stage, which runs for the longer green. ' : ''}
        The lights show on the map and change with live traffic.
      </p>
      {custom && <button className="btn small" data-testid="signal-reset" onClick={() => set({ signals: undefined })}>Reset timings</button>}
    </>
  );
}
