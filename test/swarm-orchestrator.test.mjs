import assert from 'node:assert/strict';
import test from 'node:test';
import { isTerminalTaskState, orchestrate, taskDigest } from '../dist/swarm/orchestrator.js';

const START = Date.parse('2026-01-01T00:00:00Z');
const SECOND = 1_000_000_000;
const node = (id, value = {}) => ({ id, hostname: id, role: 'worker', availability: 'active', ready: true, labels: {}, engineLabels: {},
  os: 'linux', architecture: 'x86_64', nanoCpus: 4 * SECOND, memoryBytes: 1000, ...value });

/** A swarm whose nodes do at once what the orchestrator asks for. A task whose environment has FAIL=1 fails when it starts. */
class Simulation {
  constructor(nodes = [node('local', { role: 'manager' })]) {
    Object.assign(this, { nodes, services: [], tasks: [], index: 1, now: START, historyLimit: 5, log: [], stubborn: new Set() });
  }

  service(name, value = {}) {
    const { env = '1', template = {}, mode = { Replicated: { Replicas: 1 } }, ...rest } = value;
    return { Name: name, TaskTemplate: { ContainerSpec: { Image: 'example', Env: ['V=' + env] }, RestartPolicy: { Condition: 'any', Delay: SECOND }, ...template }, Mode: mode, ...rest };
  }

  create(name, value) {
    this.index += 1;
    const service = { id: 'service-' + name, version: this.index, createdAt: this.date(), updatedAt: this.date(), spec: this.service(name, value) };
    this.services.push(service);
    return service;
  }

  update(name, value) {
    this.index += 1;
    this.services = this.services.map((service) => {
      if (service.id !== 'service-' + name) {return service;}
      const { update: _update, updateStatus: _status, ...rest } = service;
      return { ...rest, version: this.index, previousSpec: service.spec, spec: this.service(name, value),
        ...(service.jobIteration ? { jobIteration: service.jobIteration + 1 } : {}) };
    });
  }

  date() {return new Date(this.now).toISOString();}
  get(name) {return this.services.find((service) => service.id === 'service-' + name);}
  of(name) {return this.tasks.filter((task) => task.serviceId === 'service-' + name);}
  running(name) {
    return this.of(name).filter((task) => task.desiredState === 'running' && task.status.State === 'running')
      .map((task) => task.slot + ':' + task.spec.ContainerSpec.Env[0].slice(2)).sort().join(' ');
  }

  set(id, state, extra = {}) {
    this.tasks = this.tasks.map((task) => task.id === id ? { ...task, status: { ...task.status, State: state, Timestamp: this.date(), ...extra } } : task);
  }

  orchestrate() {
    const result = orchestrate({ services: this.services, tasks: this.tasks, nodes: this.nodes, localNodeId: 'local', index: this.index, now: this.now,
      historyLimit: this.historyLimit, allocatePorts: (spec) => [{ allocatedFor: spec.TaskTemplate.ContainerSpec.Env[0] }] });
    Object.assign(this, { services: [...result.services], tasks: [...result.tasks], index: result.index });
    return result;
  }

  /** One pass of the orchestrator and of the nodes. */
  step(milliseconds = 100) {
    this.now += milliseconds;
    const result = this.orchestrate();
    for (const task of this.tasks) {
      if (isTerminalTaskState(task.status.State) || this.stubborn.has(task.id)) {continue;}
      if (['shutdown', 'remove'].includes(task.desiredState)) {this.set(task.id, 'shutdown');}
      else if (task.desiredState === 'ready' && task.status.State === 'assigned') {this.set(task.id, 'ready');}
      else if (task.desiredState === 'running' && ['assigned', 'ready'].includes(task.status.State)) {
        this.set(task.id, task.spec.ContainerSpec.Env.includes('FAIL=1') ? 'failed' : 'running');
      }
    }
    return result;
  }

  run(seconds, observe = () => undefined) {
    for (let count = 0; count < seconds * 10; count += 1) {this.step(); observe();}
  }
}

test('A stop-first update replaces one replica after another', () => {
  const swarm = new Simulation();
  swarm.create('web', { mode: { Replicated: { Replicas: 3 } } });
  swarm.run(1);
  assert.equal(swarm.running('web'), '1:1 2:1 3:1');
  assert.equal(swarm.get('web').updateStatus, undefined);
  assert.equal(swarm.step().changed, false);

  swarm.update('web', { env: '2', mode: { Replicated: { Replicas: 3 } } });
  const seen = [];
  swarm.run(8, () => {if (seen.at(-1) !== swarm.running('web')) {seen.push(swarm.running('web'));}});
  assert.deepEqual(seen, ['2:1 3:1', '1:2 2:1 3:1', '1:2 3:1', '1:2 2:2 3:1', '1:2 2:2', '1:2 2:2 3:2']);
  const { updateStatus, update } = swarm.get('web');
  assert.deepEqual([updateStatus.State, updateStatus.Message, update], ['completed', 'update completed', undefined]);
  // The update ends when the last task has run for the time of the monitor.
  assert.ok(Date.parse(updateStatus.CompletedAt) - Date.parse(updateStatus.StartedAt) >= 5000);
  assert.deepEqual(swarm.of('web').map((task) => [task.slot, task.desiredState]).sort(),
    [[1, 'running'], [1, 'shutdown'], [2, 'running'], [2, 'shutdown'], [3, 'running'], [3, 'shutdown']]);
});

test('Parallelism, delay and order shape an update', () => {
  const swarm = new Simulation();
  const mode = { Replicated: { Replicas: 4 } };
  const updates = Object.entries({ pairs: { Parallelism: 2, Delay: 2 * SECOND }, all: { Parallelism: 0 }, start: { Order: 'start-first' } });
  for (const [name, UpdateConfig] of updates) {swarm.create(name, { mode, UpdateConfig });}
  swarm.run(1);
  for (const [name, UpdateConfig] of updates) {swarm.update(name, { env: '2', mode, UpdateConfig });}
  const counts = (name) => swarm.running(name).split(' ').filter(Boolean).length;
  const least = { pairs: 4, all: 4, start: 4 };
  let most = 0;
  let halfway;
  swarm.run(1.5, () => {
    for (const name of Object.keys(least)) {least[name] = Math.min(least[name], counts(name));}
    most = Math.max(most, counts('start'));
    halfway = swarm.running('pairs');
  });
  assert.deepEqual(least, { pairs: 2, all: 0, start: 4 });
  assert.equal(most, 5);
  assert.equal(halfway, '1:2 2:2 3:1 4:1');
  swarm.run(12);
  for (const name of Object.keys(least)) {
    assert.equal(swarm.running(name), '1:2 2:2 3:2 4:2');
    assert.equal(swarm.get(name).updateStatus.State, 'completed');
  }
});

test('A failed update pauses, continues or rolls back', () => {
  const swarm = new Simulation();
  const mode = { Replicated: { Replicas: 3 } };
  const broken = { ContainerSpec: { Image: 'example', Env: ['V=2', 'FAIL=1'] } };
  const updates = Object.entries({ pause: undefined, back: { FailureAction: 'rollback' }, continue: { FailureAction: 'continue' }, tolerant: { MaxFailureRatio: 1 } });
  for (const [name, UpdateConfig] of updates) {swarm.create(name, { mode, UpdateConfig });}
  swarm.run(1);
  for (const [name, UpdateConfig] of updates) {swarm.update(name, { mode, UpdateConfig, template: broken });}
  const statuses = Object.fromEntries(updates.map(([name]) => [name, []]));
  swarm.run(25, () => {
    for (const name of Object.keys(statuses)) {
      const text = swarm.get(name).updateStatus?.Message.replace(/task .*/, 'task');
      if (text && statuses[name].at(-1) !== text) {statuses[name].push(text);}
    }
  });
  assert.deepEqual(statuses, {
    pause: ['update in progress', 'update paused due to failure or early termination of task'],
    back: ['update in progress', 'update rolled back due to failure or early termination of task', 'rollback completed'],
    continue: ['update in progress', 'update completed'],
    tolerant: ['update in progress', 'update completed'],
  });
  // The replicas that the update did not reach still run the older specification.
  assert.equal(swarm.running('pause'), '2:1 3:1');
  assert.equal(swarm.running('back'), '1:1 2:1 3:1');
  const back = swarm.get('back');
  assert.equal(back.previousSpec, undefined);
  assert.deepEqual(back.spec.TaskTemplate.ContainerSpec.Env, ['V=1']);
  assert.deepEqual(back.allocatedEndpointPorts, [{ allocatedFor: 'V=1' }]);
  assert.equal(swarm.running('continue'), '');
});

test('A rollback that fails pauses', () => {
  const swarm = new Simulation();
  const service = swarm.create('web', { template: { ContainerSpec: { Image: 'example', Env: ['V=1', 'FAIL=1'] } } });
  swarm.services = [{ ...service, spec: swarm.service('web', {}) }];
  swarm.run(1);
  swarm.services = [{ ...swarm.get('web'), version: 50, spec: service.spec, updateStatus: { State: 'rollback_started', StartedAt: swarm.date(), Message: 'manually requested rollback' } }];
  swarm.run(3);
  assert.match(swarm.get('web').updateStatus.Message, /^rollback paused due to failure or early termination of task [0-9a-f]{25}$/);
  assert.equal(swarm.get('web').updateStatus.State, 'rollback_paused');
});

test('Scaling and other changes that do not concern the tasks keep them', () => {
  const swarm = new Simulation([node('local'), node('other')]);
  swarm.create('web', { mode: { Replicated: { Replicas: 4 } } });
  swarm.run(1);
  const before = new Map(swarm.of('web').map((task) => [task.slot, task.id]));
  swarm.update('web', { mode: { Replicated: { Replicas: 6 } }, UpdateConfig: { Parallelism: 3 }, Labels: { changed: 'yes' } });
  swarm.run(1);
  assert.equal(swarm.running('web'), '1:1 2:1 3:1 4:1 5:1 6:1');
  assert.ok([...before].every(([slot, id]) => swarm.of('web').some((task) => task.slot === slot && task.id === id)));
  assert.equal(swarm.get('web').updateStatus, undefined);

  // Replicas that do not run go first. Then each node keeps the same number of tasks.
  swarm.set(swarm.of('web').find((task) => task.slot === 1).id, 'starting');
  swarm.stubborn.add(swarm.of('web').find((task) => task.slot === 1).id);
  swarm.update('web', { mode: { Replicated: { Replicas: 2 } } });
  swarm.run(1);
  const left = swarm.of('web').filter((task) => task.status.State === 'running');
  assert.deepEqual([left.length, new Set(left.map((task) => task.nodeId)).size], [2, 2]);
  assert.deepEqual(swarm.of('web').filter((task) => !left.includes(task)).map((task) => [task.slot, task.desiredState]), [[1, 'remove']]);
  swarm.stubborn.clear();
  swarm.run(1);
  assert.equal(swarm.of('web').length, 2);

  // A constraint that the nodes of the tasks meet changes nothing either.
  swarm.update('web', { mode: { Replicated: { Replicas: 2 } }, template: { Placement: { Constraints: ['node.role==worker'] } } });
  swarm.run(1);
  assert.deepEqual(swarm.of('web').map((task) => task.id).sort(), left.map((task) => task.id).sort());
  assert.notEqual(taskDigest(swarm.service('web', { env: '2' })), taskDigest(swarm.service('web')));
  assert.notEqual(taskDigest(swarm.service('web', { EndpointSpec: { Ports: [{ TargetPort: 80 }] } })), taskDigest(swarm.service('web')));
});

test('Tasks that end restart as their policy says', () => {
  const swarm = new Simulation();
  const policy = (RestartPolicy) => ({ template: { ContainerSpec: { Image: 'example', Env: ['V=1', 'FAIL=1'] }, RestartPolicy } });
  swarm.create('never', policy({ Condition: 'none' }));
  swarm.create('twice', policy({ Condition: 'on-failure', Delay: SECOND, MaxAttempts: 2 }));
  swarm.create('window', policy({ Condition: 'any', Delay: 0, MaxAttempts: 2, Window: 5 * SECOND }));
  swarm.create('always', policy({ Condition: 'any', Delay: 2 * SECOND }));
  swarm.create('clean', { template: { RestartPolicy: { Condition: 'on-failure' } } });
  swarm.run(2);
  swarm.set(swarm.of('clean')[0].id, 'complete');
  swarm.run(8);
  assert.equal(swarm.of('never').length, 1);
  assert.equal(swarm.of('clean').length, 1);
  assert.deepEqual(swarm.of('twice').map((task) => [task.desiredState, task.status.State, task.attempt]),
    [['shutdown', 'failed', 0], ['shutdown', 'failed', 1], ['shutdown', 'failed', 2]]);
  assert.equal(swarm.of('window').length, 3);
  assert.ok(swarm.of('always').length >= 5);
  const [first, second] = swarm.of('always');
  assert.ok(Date.parse(second.status.Timestamp) - Date.parse(first.status.Timestamp) >= 2000);

  // A change of the service tries again.
  swarm.update('twice', { ...policy({ Condition: 'on-failure', Delay: SECOND, MaxAttempts: 2 }), Labels: { again: 'yes' } });
  swarm.step();
  assert.equal(swarm.of('twice').filter((task) => task.desiredState === 'running').length, 1);
});

test('The history keeps some tasks for each replica', () => {
  const swarm = new Simulation();
  swarm.historyLimit = 2;
  const failing = { ContainerSpec: { Image: 'example', Env: ['V=1', 'FAIL=1'] }, RestartPolicy: { Condition: 'any', Delay: 0 } };
  swarm.create('short', { template: failing, mode: { Replicated: { Replicas: 2 } } });
  swarm.create('counted', { template: { ...failing, RestartPolicy: { Delay: 0, MaxAttempts: 4 } } });
  swarm.run(5);
  assert.deepEqual([1, 2].map((slot) => swarm.of('short').filter((task) => task.slot === slot).length), [2, 2]);
  assert.equal(swarm.of('counted').length, 5);
  swarm.historyLimit = -1;
  swarm.run(2);
  assert.ok(swarm.of('short').length > 10);
  swarm.historyLimit = 0;
  swarm.services = [];
  swarm.run(1);
  assert.deepEqual(swarm.tasks, []);
});

test('Drained, paused and lost nodes', () => {
  const swarm = new Simulation([node('local'), node('other')]);
  swarm.create('web', { mode: { Replicated: { Replicas: 4 } } });
  swarm.create('each', { mode: { Global: {} } });
  swarm.run(1);
  const on = (id) => swarm.tasks.filter((task) => task.nodeId === id && task.status.State === 'running' && task.desiredState === 'running').length;
  assert.deepEqual([on('local'), on('other')], [3, 3]);
  const change = (id, value) => {swarm.nodes = swarm.nodes.map((item) => item.id === id ? { ...item, ...value } : item);};
  change('other', { availability: 'pause' });
  swarm.run(1);
  assert.deepEqual([on('local'), on('other')], [3, 3]);
  change('other', { availability: 'drain' });
  swarm.run(1);
  assert.deepEqual([on('local'), on('other')], [5, 0]);
  change('local', { availability: 'drain' });
  swarm.run(1);
  const pending = swarm.of('web').filter((task) => task.status.State === 'pending');
  assert.equal(pending.length, 4);
  assert.deepEqual([pending[0].status.Message, pending[0].status.Err], ['pending task scheduling', 'no suitable node (2 nodes not available for new tasks)']);
  change('local', { availability: 'active' });
  change('other', { availability: 'active' });
  swarm.run(1);
  assert.deepEqual([on('local'), on('other')], [3, 3]);

  // Nobody reports the end of the tasks of a node that is gone.
  swarm.tasks.filter((task) => task.nodeId === 'other').forEach((task) => swarm.stubborn.add(task.id));
  change('other', { ready: false });
  swarm.run(1);
  assert.deepEqual([on('local'), on('other')], [5, 0]);
  assert.ok(swarm.tasks.filter((task) => task.nodeId === 'other').every((task) => isTerminalTaskState(task.status.State)));
  assert.equal(swarm.of('each').filter((task) => task.nodeId === 'other' && task.desiredState !== 'shutdown').length, 0);
});

test('A new task waits for the task that it replaces, but not forever', () => {
  const swarm = new Simulation([node('other')]);
  swarm.create('web');
  swarm.run(1);
  const [old] = swarm.of('web');
  swarm.stubborn.add(old.id);
  swarm.update('web', { env: '2' });
  swarm.run(50);
  assert.equal(swarm.running('web'), '');
  assert.equal(swarm.of('web').find((task) => task.id !== old.id).desiredState, 'ready');
  swarm.run(15);
  assert.equal(swarm.running('web'), '1:2');
  assert.equal(swarm.tasks.find((task) => task.id === old.id).status.State, 'running');
  // The node had enough time to report that the older task ended.
  swarm.run(10);
  assert.equal(swarm.tasks.find((task) => task.id === old.id).status.State, 'shutdown');
});

test('Pending tasks say why no node takes them', () => {
  const nodes = [node('local', { role: 'manager', labels: { zone: 'a' } }), node('other', { architecture: 'aarch64', nanoCpus: SECOND, memoryBytes: 100 })];
  const reason = (value, more = () => undefined) => {
    const swarm = new Simulation(nodes);
    more(swarm);
    swarm.create('web', value);
    swarm.run(1);
    return swarm.of('web').map((task) => task.nodeId || task.status.Err);
  };
  const two = { Replicated: { Replicas: 2 } };
  const reserve = (value) => ({ Resources: { Reservations: value } });
  assert.deepEqual(reason({ template: { Placement: { Constraints: ['node.labels.zone==b'] } } }), ['no suitable node (scheduling constraints not satisfied on 2 nodes)']);
  assert.deepEqual(reason({ template: { Placement: { Constraints: ['node.labels.zone==a'] } } }), ['local']);
  assert.deepEqual(reason({ template: { Placement: { Constraints: ['node.labels.zone!=a'] } } }), ['other']);
  assert.deepEqual(reason({ template: { Placement: { Constraints: ['nonsense'] } } }), ['no suitable node (scheduling constraints not satisfied on 2 nodes)']);
  assert.deepEqual(reason({ template: reserve({ NanoCPUs: 5 * SECOND }) }), ['no suitable node (insufficient resources on 2 nodes)']);
  assert.deepEqual(reason({ mode: two, template: reserve({ MemoryBytes: 600 }) }).sort(), ['local', 'no suitable node (insufficient resources on 2 nodes)']);
  assert.deepEqual(reason({ template: { Placement: { Platforms: [{ OS: 'linux', Architecture: 'arm64' }] } } }), ['other']);
  assert.deepEqual(reason({ template: { Placement: { Platforms: [{ OS: 'windows' }] } } }), ['no suitable node (unsupported platform on 2 nodes)']);
  assert.deepEqual(reason({ template: { Placement: { Platforms: [{ OS: 'windows' }, { OS: 'linux', Architecture: 'amd64' }] } } }), ['local']);
  assert.deepEqual(reason({ mode: { Replicated: { Replicas: 3 } }, template: { Placement: { MaxReplicas: 1 } } }).sort(),
    ['local', 'no suitable node (max replicas per node limit exceed)', 'other']);
  const port = { EndpointSpec: { Ports: [{ TargetPort: 80, PublishedPort: 8080, PublishMode: 'host' }] } };
  assert.deepEqual(reason({ ...port, mode: { Replicated: { Replicas: 3 } } }).sort(), ['local', 'no suitable node (host-mode port already in use on 2 nodes)', 'other']);
  assert.deepEqual(reason({ template: { Placement: { Constraints: ['node.role==manager'], Platforms: [{ Architecture: 'arm64' }] } } }),
    ['no suitable node (scheduling constraints not satisfied on 1 node; unsupported platform on 1 node)']);
});

test('Tasks spread over nodes and over the groups of a preference', () => {
  const nodes = ['a1', 'a2', 'a3', 'b1'].map((id) => node(id, { labels: { rack: id[0] }, engineLabels: { disk: id[0] } }));
  for (const descriptor of ['node.labels.rack', 'engine.labels.disk']) {
    const swarm = new Simulation(nodes);
    swarm.create('web', { mode: { Replicated: { Replicas: 6 } }, template: { Placement: { Preferences: [{ Spread: { SpreadDescriptor: descriptor } }] } } });
    swarm.create('plain', { mode: { Replicated: { Replicas: 4 } } });
    swarm.run(1);
    const count = (name, rack) => swarm.of(name).filter((task) => task.nodeId.startsWith(rack)).length;
    assert.deepEqual([count('web', 'a'), count('web', 'b')], [3, 3]);
    assert.equal(new Set(swarm.of('plain').map((task) => task.nodeId)).size, 4);
  }
});

test('Jobs run their tasks as often as asked', () => {
  const swarm = new Simulation([node('local'), node('other')]);
  const job = (name, mode, template) => {
    const service = swarm.create(name, { mode, template });
    swarm.services = swarm.services.map((item) => item.id === service.id ? { ...item, jobIteration: service.version } : item);
  };
  job('some', { ReplicatedJob: { MaxConcurrent: 2, TotalCompletions: 5 } });
  job('each', { GlobalJob: {} });
  job('broken', { ReplicatedJob: { MaxConcurrent: 1, TotalCompletions: 2 } },
    { ContainerSpec: { Image: 'example', Env: ['V=1', 'FAIL=1'] }, RestartPolicy: { Condition: 'on-failure', Delay: 0, MaxAttempts: 1 } });
  let most = 0;
  for (let count = 0; count < 60; count += 1) {
    swarm.step();
    most = Math.max(most, swarm.of('some').filter((task) => task.status.State === 'running').length);
    if (count % 5 === 4) {
      for (const task of swarm.tasks.filter((item) => item.status.State === 'running')) {swarm.set(task.id, 'complete');}
    }
  }
  assert.equal(most, 2);
  assert.deepEqual(swarm.of('some').map((task) => [task.slot, task.desiredState, task.status.State]), [0, 1, 2, 3, 4].map((slot) => [slot, 'complete', 'complete']));
  assert.deepEqual(swarm.of('each').map((task) => task.nodeId).sort(), ['local', 'other']);
  assert.deepEqual(swarm.of('broken').map((task) => [task.slot, task.status.State]), [[0, 'failed'], [0, 'failed']]);

  // A change runs the job again and forgets the older tasks.
  const iteration = swarm.get('some').jobIteration;
  swarm.update('some', { env: '2', mode: { ReplicatedJob: { MaxConcurrent: 5, TotalCompletions: 5 } } });
  swarm.run(1);
  assert.equal(swarm.running('some'), '0:2 1:2 2:2 3:2 4:2');
  assert.ok(swarm.of('some').every((task) => task.jobIteration === iteration + 1));
});

test('State of older versions goes on without a restart', () => {
  const swarm = new Simulation();
  const web = swarm.create('web');
  const job = swarm.create('job', { mode: { ReplicatedJob: { MaxConcurrent: 1, TotalCompletions: 2 } } });
  const task = (id, service, slot, state, desiredState) => ({ id, version: 1, createdAt: swarm.date(), updatedAt: swarm.date(), name: id, labels: {},
    spec: structuredClone(service.spec.TaskTemplate), serviceId: service.id, slot, nodeId: 'local', status: { State: state, Timestamp: swarm.date() }, desiredState });
  // They had no digest, and jobs numbered their tasks from 1.
  swarm.tasks = [task('web.1', web, 1, 'running', 'running'), task('job.1', job, 1, 'complete', 'complete'), task('job.2', job, 2, 'complete', 'complete')];
  swarm.run(2);
  assert.deepEqual(swarm.tasks.map((item) => item.id), ['web.1', 'job.1', 'job.2']);
  swarm.update('web', { env: '2' });
  swarm.run(2);
  assert.equal(swarm.running('web'), '1:2');
});
