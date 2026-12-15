import { useState } from 'react';
import { EVENT_COLOURS, markerColour } from '../map/traffic/eventLayer';
import { INCIDENT_TYPES, type IncidentFrequency } from '../sim/events/incidents';
import { EVENT_LABEL, EVENT_TYPES, type EventTiming, type RoadworksOptions, type ScenarioVehicles, type TrafficEventDef, type TrafficEventStatus, type TrafficEventType, type TripStats } from '../sim/events/types';
import { useAppStore } from '../state/store';
import { IconChevron, IconDelete, IconPause, IconPlay } from './icons';

const TIMINGS: [EventTiming, string, string][] = [
  ['short', 'Short', 'Clear up about three times quicker than in real life'],
  ['realistic', 'Realistic', 'Real-life clear-up times'],
  ['long', 'Long', 'Clear up slower than usual'],
];

const WORKS_LANES: [RoadworksOptions['lanes'], string, string][] = [
  [1, '1 lane', 'Cone off one lane on the side of the road you click (on a single carriageway, one lane is left for both directions)'],
  [2, '2 lanes', 'Cone off two lanes (roads with three or more lanes; one lane always stays open)'],
  ['all', 'Road closed', 'Close the road (both directions of a single carriageway): traffic is diverted'],
];
const WORKS_LENGTH: [number, string][] = [[100, '100 m'], [250, '250 m'], [500, '500 m'], [1000, '1 km']];
const WORKS_HOURS: [number | null, string, string][] = [
  [null, 'Until removed', 'The works stay until you remove them'],
  [1, '1 h', 'Finished after 1 hour of simulated time'],
  [4, '4 h', 'Finished after 4 hours of simulated time'],
  [12, '12 h', 'Finished after 12 hours of simulated time'],
  [48, '2 days', 'Finished after 2 days of simulated time'],
];

const SCENARIO_VEHICLES: [ScenarioVehicles, string, string][] = [
  ['mixed', 'Mixed', 'A usual mix: mostly cars, some vans, lorries and buses'],
  ['cars', 'Cars', 'Cars only'],
  ['vans', 'Vans', 'Vans only'],
  ['lorries', 'Lorries', 'Lorries only'],
  ['buses', 'Buses', 'Buses only'],
];
const SCENARIO_COUNT: [number | null, string, string][] = [
  [10, '10', 'Send 10 vehicles, then finish'], [25, '25', 'Send 25 vehicles, then finish'],
  [50, '50', 'Send 50 vehicles, then finish'], [100, '100', 'Send 100 vehicles, then finish'],
  [null, 'Non-stop', 'Keep sending them until you remove the scenario'],
];
const SCENARIO_RATE: [number, string, string][] = [
  [2, '2', 'Two vehicles a minute'], [6, '6', 'Six vehicles a minute (one every 10 s)'],
  [12, '12', 'Twelve vehicles a minute (one every 5 s)'], [30, '30', 'Thirty vehicles a minute (one every 2 s): as much as a lane takes'],
];

const INCIDENT_OFTEN: [IncidentFrequency, string, string][] = [
  ['rare', 'Rarely', 'About one every 40 minutes of simulated time (at most 2 at once)'],
  ['sometimes', 'Sometimes', 'About one every 15 minutes of simulated time (at most 4 at once)'],
  ['often', 'Often', 'About one every 5 minutes of simulated time (at most 7 at once)'],
];
const INCIDENT_LABEL: Record<(typeof INCIDENT_TYPES)[number], string> = {
  breakdown: 'Breakdowns', collision: 'Collisions', roadworks: 'Roadworks', emergency: '999 calls', pursuit: 'Pursuits',
};

/** Simulated seconds as m:ss. */
function clock(sec: number): string {
  const t = Math.round(sec);
  return `${Math.floor(t / 60)}:${String(t % 60).padStart(2, '0')}`;
}

/** A scenario's journeys, for its row. */
function tripLine(t: TripStats): string {
  const parts = [`${t.arrived} of ${t.sent} arrived`];
  if (t.driving) parts.push(`${t.driving} on the way`);
  if (t.lost) parts.push(`${t.lost} didn't make it`);
  return parts.join(' · ');
}

/** One row of choices. */
function Choice<T>({ label, value, options, onPick, testid, wrap }: {
  label: string; value: T; options: [T, string, string?][]; onPick: (v: T) => void; testid: string; wrap?: boolean;
}) {
  return (
    <div className={wrap ? 'traffic-row wrap' : 'traffic-row'}>
      <span className="field-label">{label}</span>
      <div className={wrap ? 'segmented wrap' : 'segmented'} role="radiogroup" aria-label={label}>
        {options.map(([v, text, title]) => (
          <button key={String(v)} role="radio" aria-checked={value === v} className={value === v ? 'active' : ''} title={title}
            data-testid={`${testid}-${String(v)}`} onClick={() => onPick(v)}>{text}</button>
        ))}
      </div>
    </div>
  );
}

/** What the panel calls an event. */
function title(e: TrafficEventDef): string {
  if (e.type === 'collision') return `${e.collision?.severity === 'serious' ? 'Serious' : 'Minor'} collision`;
  if (e.type === 'roadworks') return e.roadworks?.lanes === 'all' ? 'Roadworks (road closed)' : 'Roadworks';
  if (e.type === 'closure') return `${e.closure?.reason === 'police' ? 'Police' : 'Road'} closure${e.closure?.which === 'one' ? ' (one way)' : ''}`;
  if (e.type === 'pursuit') {
    const end = e.pursuit?.ending;
    return `Police pursuit${end === 'crash' ? ' (ends in a crash)' : end === 'caught' ? ' (suspect caught)' : end === 'escape' ? ' (suspect escapes)' : ''}`;
  }
  if (e.type === 'scenario') return `Scenario${e.scenario ? ` (${e.scenario.count ?? 'non-stop'}, ${SCENARIO_VEHICLES.find(([v]) => v === e.scenario!.vehicles)?.[1].toLowerCase()})` : ''}`;
  if (e.type === 'emergency') return e.emergency?.call === 'fire' ? 'Vehicle fire' : e.emergency?.call === 'police' ? 'Police stop' : `Medical emergency${e.emergency?.air ? ' (air ambulance)' : ''}`;
  return EVENT_LABEL[e.type];
}

/** Simulated seconds as minutes for the panel. */
function minutes(sec: number): string {
  const m = Math.round(sec / 60);
  return m < 1 ? '<1 min' : m < 120 ? `${m} min` : `${Math.floor(m / 60)} h ${m % 60} min`;
}

function detail(st: TrafficEventStatus | undefined, def: TrafficEventDef, running: boolean): string {
  if (!running) return 'Starts when live traffic is on';
  if (!st) return 'Starting…';
  if (st.state === 'done') return def.type === 'scenario' ? `Finished after ${minutes(st.elapsed)}` : `Cleared after ${minutes(st.elapsed)}`;
  if (st.state === 'outside' || st.state === 'unplaced' || st.state === 'failed') return st.phase;
  const parts = [st.elapsed > 0 ? `${minutes(st.elapsed)} in` : 'Just started'];
  const lasting = def.type === 'roadworks' || def.type === 'closure';
  if (st.remaining != null) parts.push(`${def.type === 'roadworks' || def.type === 'scenario' ? 'finished' : def.type === 'closure' ? 'reopens' : 'clears'} in ~${minutes(st.remaining)}`);
  else if (lasting) parts.push(def.type === 'closure' ? 'until reopened' : 'until removed');
  if (st.blocked) parts.push(st.blocked[0] ? `${st.blocked[0]} of ${st.blocked[1]} lane${st.blocked[1] === 1 ? '' : 's'} blocked` : 'no lane blocked');
  return `${def.paused ? 'Paused · ' : ''}${parts.join(' · ')}`;
}

/**
 * The Events panel (inside the Live traffic panel): place breakdowns and
 * other incidents on the map, see what each is doing, pause or remove them.
 * Events affect the traffic only; they never change the design.
 */
export function EventsSection() {
  const events = useAppStore((s) => s.events);
  const status = useAppStore((s) => s.eventStatus);
  const placing = useAppStore((s) => s.placingEvent);
  const placingFrom = useAppStore((s) => s.placingFrom);
  const options = useAppStore((s) => s.eventOptions);
  const incidents = useAppStore((s) => s.incidents);
  const running = useAppStore((s) => s.trafficStatus.state === 'running');
  const { setPlacingEvent, setEventOptions, setIncidents, updateTrafficEvent, removeTrafficEvent, removeDoneEvents } = useAppStore.getState();
  const [open, setOpen] = useState(true);
  const [type, setType] = useState<TrafficEventType>('breakdown');
  const done = events.filter((e) => status[e.id]?.state === 'done').length;

  return (
    <>
      <button className="traffic-section" aria-expanded={open} data-testid="events-toggle" onClick={() => setOpen(!open)}>
        Events{events.length ? ` (${events.length})` : ''} <IconChevron className={open ? 'up' : ''} />
      </button>
      {open && (
        <div className="traffic-vis events" data-testid="events-panel">
          <div className="incidents" data-testid="incidents">
            <Choice label="Random incidents" value={incidents.on} testid="incidents-on" onPick={(on) => setIncidents({ on })}
              options={[[false, 'Off', 'Events happen only where you place them'], [true, 'On', 'Incidents also happen on their own, on busy roads in view, and leave the list once cleared']]} />
            {incidents.on && (
              <>
                <Choice label="How often" value={incidents.often} options={INCIDENT_OFTEN} testid="incidents-often" onPick={(often) => setIncidents({ often })} />
                <div className="segmented wrap kinds" role="group" aria-label="Kinds of incident">
                  {INCIDENT_TYPES.map((t) => {
                    const on = incidents.types.includes(t);
                    return (
                      <button key={t} aria-pressed={on} className={on ? 'active' : ''} data-testid={`incident-kind-${t}`}
                        title={on ? `${INCIDENT_LABEL[t]} happen at random (click to stop them)` : `${INCIDENT_LABEL[t]} don't happen at random (click to include them)`}
                        onClick={() => setIncidents({ types: on ? incidents.types.filter((x) => x !== t) : INCIDENT_TYPES.filter((x) => x === t || incidents.types.includes(x)) })}>
                        {INCIDENT_LABEL[t]}
                      </button>
                    );
                  })}
                </div>
                {incidents.types.length === 0 && <p className="field-hint">Pick at least one kind of incident.</p>}
              </>
            )}
          </div>
          <div className="segmented wide grid2" role="radiogroup" aria-label="Event type">
            {EVENT_TYPES.map((t) => (
              <button key={t.type} role="radio" aria-checked={type === t.type} className={type === t.type ? 'active' : ''} title={t.hint}
                data-testid={`event-type-${t.type}`} onClick={() => setType(t.type)}>{t.label}</button>
            ))}
          </div>
          {type !== 'roadworks' && type !== 'closure' && type !== 'scenario' && <div className="traffic-row">
            <span className="field-label">Clear-up time</span>
            <div className="segmented" role="radiogroup" aria-label="Clear-up time">
              {TIMINGS.map(([v, label, title]) => (
                <button key={v} role="radio" aria-checked={options.timing === v} className={options.timing === v ? 'active' : ''} title={title}
                  data-testid={`event-timing-${v}`} onClick={() => setEventOptions({ timing: v })}>{label}</button>
              ))}
            </div>
          </div>}
          {type === 'roadworks' && (
            <>
              <Choice label="Closes" value={options.roadworks.lanes} options={WORKS_LANES} testid="works-lanes"
                onPick={(lanes) => setEventOptions({ roadworks: { ...options.roadworks, lanes } })} />
              <Choice label="Length" value={options.roadworks.length} options={WORKS_LENGTH} testid="works-length"
                onPick={(length) => setEventOptions({ roadworks: { ...options.roadworks, length } })} />
              {options.roadworks.lanes === 1 && (
                <Choice label="One-lane working" value={options.roadworks.control} testid="works-control"
                  options={[['lights' as const, 'Temporary lights', 'Single carriageways: temporary traffic lights let each direction through in turn'],
                    ['giveway' as const, 'Give way', 'Single carriageways: traffic on the works side gives way to oncoming traffic']]}
                  onPick={(control) => setEventOptions({ roadworks: { ...options.roadworks, control } })} />
              )}
              <Choice label="Lasts" value={options.roadworks.hours} options={WORKS_HOURS} testid="works-hours"
                onPick={(hours) => setEventOptions({ roadworks: { ...options.roadworks, hours } })} />
            </>
          )}
          {type === 'closure' && (
            <>
              <Choice label="Closes" value={options.closure.which} testid="closure-which"
                options={[['both' as const, 'Both ways', 'Both directions (both carriageways of a dual carriageway) between the junctions'],
                  ['one' as const, 'One way', 'Only the direction (carriageway) under the click']]}
                onPick={(which) => setEventOptions({ closure: { ...options.closure, which } })} />
              <Choice label="Closed by" value={options.closure.reason} testid="closure-reason"
                options={[['planned' as const, 'Barriers', 'A planned closure: barriers and signs'],
                  ['police' as const, 'Police', 'A police closure: a police car blocks the road, blue lights on']]}
                onPick={(reason) => setEventOptions({ closure: { ...options.closure, reason } })} />
              <Choice label="Reopens" value={options.closure.hours} testid="closure-hours"
                options={WORKS_HOURS.map(([h, label, title]) => [h, h == null ? 'When removed' : label, (title ?? '').replace('The works stay until you remove them', 'Stays closed until you remove it').replace('Finished', 'Reopens')] as [number | null, string, string])}
                onPick={(hours) => setEventOptions({ closure: { ...options.closure, hours } })} />
            </>
          )}
          {type === 'breakdown' && (
            <div className="traffic-row">
              <span className="field-label">Stops</span>
              <div className="segmented" role="radiogroup" aria-label="Where the vehicle stops">
                <button role="radio" aria-checked={options.breakdown.where === 'auto'} className={options.breakdown.where === 'auto' ? 'active' : ''}
                  title="On the hard shoulder of a motorway or the verge of a single carriageway; in the nearside lane of other roads"
                  data-testid="event-where-auto" onClick={() => setEventOptions({ breakdown: { where: 'auto' } })}>Where it can</button>
                <button role="radio" aria-checked={options.breakdown.where === 'lane'} className={options.breakdown.where === 'lane' ? 'active' : ''}
                  title="Blocks the nearside lane" data-testid="event-where-lane" onClick={() => setEventOptions({ breakdown: { where: 'lane' } })}>In the lane</button>
              </div>
            </div>
          )}
          {type === 'collision' && (
            <div className="traffic-row">
              <span className="field-label">Severity</span>
              <div className="segmented" role="radiogroup" aria-label="How serious">
                <button role="radio" aria-checked={options.collision.severity === 'minor'} className={options.collision.severity === 'minor' ? 'active' : ''}
                  title="A shunt blocks the lane under the click until the vehicles are moved aside (15–45 min)"
                  data-testid="event-severity-minor" onClick={() => setEventOptions({ collision: { ...options.collision, severity: 'minor' } })}>Minor</button>
                <button role="radio" aria-checked={options.collision.severity === 'serious'} className={options.collision.severity === 'serious' ? 'active' : ''}
                  title="The road is closed while police, ambulance and fire crews work; traffic is sent another way (1–2 hours)"
                  data-testid="event-severity-serious" onClick={() => setEventOptions({ collision: { ...options.collision, severity: 'serious' } })}>Serious</button>
              </div>
            </div>
          )}
          {type === 'collision' && options.collision.severity === 'serious' && (
            <Choice label="Air ambulance" value={options.collision.air ?? 'maybe'} testid="collision-air"
              options={[['maybe' as const, 'Maybe', 'Sent to about half of serious collisions'],
                ['yes' as const, 'Yes', 'An air ambulance lands on the closed road beyond the scene'],
                ['no' as const, 'No', 'Road ambulance only']]}
              onPick={(air) => setEventOptions({ collision: { ...options.collision, air } })} />
          )}
          {type === 'emergency' && (
            <>
              <Choice label="Call" value={options.emergency.call} testid="emergency-call"
                options={[['medical' as const, 'Medical', 'Someone taken ill by the road: an ambulance comes on blue lights, then takes them to hospital'],
                  ['fire' as const, 'Vehicle fire', 'A vehicle on fire at the roadside: a fire engine and police come, the lane beside it closes until the fire is out'],
                  ['police' as const, 'Police stop', 'A patrol car pulls a vehicle over onto the hard shoulder or verge']]}
                onPick={(call) => setEventOptions({ emergency: { ...options.emergency, call } })} />
              {options.emergency.call === 'medical' && (
                <Choice label="Air ambulance" value={options.emergency.air} testid="emergency-air"
                  options={[[false, 'No', 'Road ambulance only'], [true, 'Yes', 'An air ambulance lands in a field beside the road as well']]}
                  onPick={(air) => setEventOptions({ emergency: { ...options.emergency, air } })} />
              )}
            </>
          )}
          {type === 'pursuit' && (
            <>
              <Choice label="Ends" value={options.pursuit.ending} testid="pursuit-ending"
                options={[['any' as const, 'Any', 'Left to chance: a crash if the driver loses control, otherwise caught or away after a few minutes'],
                  ['crash' as const, 'Crash', 'The driver loses control and crashes into the barrier: the road is closed while the emergency services work, then reopens a lane at a time'],
                  ['caught' as const, 'Caught', 'A stinger stops the car (or traffic boxes it in) and the driver is arrested'],
                  ['escape' as const, 'Escape', 'The driver gets away and the pursuit is called off']]}
                onPick={(ending) => setEventOptions({ pursuit: { ...options.pursuit, ending } })} />
              <Choice label="Crash risk" value={options.pursuit.risk} testid="pursuit-risk"
                options={[['never' as const, 'Never', 'The driver never loses control'],
                  ['low' as const, 'Low', 'About a 2% chance of losing control on each risky move (cutting in, undertaking, overtaking into oncoming traffic, running a junction)'],
                  ['medium' as const, 'Medium', 'About a 5% chance on each risky move'],
                  ['high' as const, 'High', 'About a 10% chance on each risky move']]}
                onPick={(risk) => setEventOptions({ pursuit: { ...options.pursuit, risk } })} />
              <Choice label="Helicopter" value={options.pursuit.air} testid="pursuit-air"
                options={[['maybe' as const, 'Maybe', 'A police helicopter joins about half of pursuits'],
                  ['yes' as const, 'Yes', 'A police helicopter joins and tracks the car from above'],
                  ['no' as const, 'No', 'Patrol cars only']]}
                onPick={(air) => setEventOptions({ pursuit: { ...options.pursuit, air } })} />
            </>
          )}
          {type === 'scenario' && (
            <>
              <Choice label="Vehicles" value={options.scenario.vehicles} options={SCENARIO_VEHICLES} testid="scenario-vehicles" wrap
                onPick={(vehicles) => setEventOptions({ scenario: { ...options.scenario, vehicles } })} />
              <Choice label="How many" value={options.scenario.count} options={SCENARIO_COUNT} testid="scenario-count"
                onPick={(count) => setEventOptions({ scenario: { ...options.scenario, count } })} />
              <Choice label="A minute" value={options.scenario.rate} options={SCENARIO_RATE} testid="scenario-rate"
                onPick={(rate) => setEventOptions({ scenario: { ...options.scenario, rate } })} />
            </>
          )}
          {placing ? (
            <div className="event-placing" data-testid="event-placing" role="status">
              {placing === 'scenario'
                ? (placingFrom ? 'Now click the destination (B)' : 'Click a road where the journeys start (A)')
                : `Click a road on the map to place the ${EVENT_LABEL[placing].toLowerCase()}`}
              <button className="btn small" onClick={() => setPlacingEvent(null)}>Cancel (Esc)</button>
            </div>
          ) : (
            <button className="btn primary" data-testid="event-add" onClick={() => setPlacingEvent(type)}>
              {type === 'scenario' ? 'Pick start and destination on the map' : `Place ${EVENT_LABEL[type].toLowerCase()} on the map`}
            </button>
          )}
          {events.length > 0 && (
            <ul className="event-list" data-testid="event-list">
              {events.map((e) => {
                const st = status[e.id];
                return (
                  <li key={e.id} data-testid="event-item" data-state={e.paused ? 'paused' : st?.state ?? 'waiting'}>
                    <span className="event-dot" style={{ background: running ? markerColour(st, e) : EVENT_COLOURS.waiting }}>{e.number}</span>
                    <div className="event-text">
                      <div className="event-title">{title(e)} · {e.road}{e.scenario ? ` → ${e.scenario.toRoad}` : ''}</div>
                      {running && st && st.state !== 'done' && st.state !== 'outside' && st.state !== 'unplaced' && st.state !== 'failed' && <div className="event-phase">{st.phase}</div>}
                      <div className="event-detail">{e.auto && <span className="event-auto" title="Happened on its own (random incidents)">Random</span>}{detail(st, e, running)}</div>
                      {running && st?.trips && st.trips.sent > 0 && (
                        <div className="event-trips" data-testid="scenario-stats">
                          <div>{tripLine(st.trips)}</div>
                          {st.trips.mean != null && (
                            <div title="Journey times so far, against the time with the roads to itself (at the speed limits)">
                              Journey {clock(st.trips.mean)} average · {clock(st.trips.best!)}–{clock(st.trips.worst!)} · free-flow {clock(st.trips.free)}
                              {st.trips.mean > st.trips.free * 1.05 ? ` (+${Math.round((st.trips.mean / st.trips.free - 1) * 100)}%)` : ''}
                            </div>
                          )}
                        </div>
                      )}
                    </div>
                    {st?.state !== 'done' && (
                      <button className="tb-btn icon-sm" data-testid="event-pause" title={e.paused ? 'Resume this event' : 'Pause this event'}
                        aria-label={e.paused ? 'Resume event' : 'Pause event'} onClick={() => updateTrafficEvent(e.id, { paused: !e.paused })}>
                        {e.paused ? <IconPlay /> : <IconPause />}
                      </button>
                    )}
                    <button className="tb-btn icon-sm" data-testid="event-remove" title="Remove this event (clears it at once)" aria-label="Remove event"
                      onClick={() => removeTrafficEvent(e.id)}>
                      <IconDelete />
                    </button>
                  </li>
                );
              })}
            </ul>
          )}
          {done > 0 && <button className="btn small" data-testid="events-remove-done" onClick={removeDoneEvents}>Remove cleared events</button>}
        </div>
      )}
    </>
  );
}
