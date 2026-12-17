const mockBrowsers = [];
const mockReceivers = {};

jest.mock('bonjour', () => () => ({
  find: jest.fn((_options, onUp) => {
    const browser = { onUp, stop: jest.fn() };
    mockBrowsers.push(browser);
    return browser;
  }),
}));
jest.mock('yamaha-nodejs', () => jest.fn(host => mockReceivers[host] || {
  getSystemConfig: jest.fn().mockRejectedValue(new Error('connect EHOSTUNREACH')),
}));

const HOST = '192.0.2.1';
let systemId = 0;

function makeReceiver(presets = {}) {
  systemId++;
  return {
    getSystemConfig: jest.fn().mockResolvedValue({
      YAMAHA_AV: { System: [{ Config: [{ Model_Name: ['RX-V1'], System_ID: [`ID${systemId}`] }] }] },
    }),
    getAvailableZones: jest.fn().mockResolvedValue([]),
    getTunerPresetList: jest.fn().mockResolvedValue(presets),
    setMainInputTo: jest.fn().mockResolvedValue(),
    selectTunerPreset: jest.fn().mockResolvedValue(),
  };
}

function makeService() {
  const handlers = [];
  const characteristic = {
    on: jest.fn((event, handler) => {
      handlers.push(handler);
      return characteristic;
    }),
  };
  const service = {
    handlers,
    setCharacteristic: jest.fn(() => service),
    getCharacteristic: jest.fn(() => characteristic),
  };
  return service;
}

function makeApi() {
  const events = {};
  return {
    events,
    on: (event, handler) => {
      events[event] = handler;
    },
    hap: {
      uuid: { generate: value => value },
      Service: { AccessoryInformation: 'Information', Switch: 'Switch' },
      Characteristic: {},
    },
    platformAccessory: class {
      constructor(name, uuid) {
        this.displayName = name;
        this.UUID = uuid;
        this.services = {};
      }

      getService(type) {
        return this.services[type];
      }

      addService(type) {
        this.services[type] = makeService();
        return this.services[type];
      }
    },
    registerPlatformAccessories: jest.fn(),
    unregisterPlatformAccessories: jest.fn(),
  };
}

function makeLog() {
  return Object.assign(jest.fn(), { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn(), success: jest.fn() });
}

function makePlatform(config = {}) {
  const api = makeApi();
  const log = makeLog();
  let Platform;
  require('./index.js')({ registerPlatform: (_plugin, _name, platform) => {
    Platform = platform;
  } });
  const platform = new Platform(log, config, api);
  return { api, log, platform };
}

const registered = api => api.registerPlatformAccessories.mock.calls.flatMap(call => call[2]).map(accessory => accessory.displayName);

beforeEach(() => {
  jest.useFakeTimers();
  mockBrowsers.length = 0;
  Object.keys(mockReceivers).forEach(host => delete mockReceivers[host]);
  jest.spyOn(process, 'exit').mockImplementation(() => {});
  jest.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  jest.clearAllTimers();
  jest.useRealTimers();
  jest.restoreAllMocks();
});

describe('when no receiver is found', () => {
  test('Homebridge keeps running and the problem is logged once', async () => {
    const { api, log, platform } = makePlatform();
    platform.configureAccessory({ displayName: 'Cached', UUID: 'cached', context: {} });
    api.events.didFinishLaunching();
    await jest.advanceTimersByTimeAsync(10 * 60 * 1000);

    expect(process.exit).not.toHaveBeenCalled();
    expect(log.error).toHaveBeenCalledTimes(1);
    expect(api.unregisterPlatformAccessories).not.toHaveBeenCalled();
  });

  test('a receiver at a manual address is picked up once it is switched on', async () => {
    const { api } = makePlatform({ party_switch: false, radio_presets: true, manual_addresses: { Lounge: HOST } });
    api.events.didFinishLaunching();
    await jest.advanceTimersByTimeAsync(60 * 1000);
    expect(api.registerPlatformAccessories).not.toHaveBeenCalled();

    mockReceivers[HOST] = makeReceiver({ 1: { value: 98.1 } });
    await jest.advanceTimersByTimeAsync(3 * 60 * 1000);
    expect(registered(api)).toEqual(['Preset 98']);
  });

  test('a receiver found by discovery later is picked up, and searching then stops', async () => {
    const { api } = makePlatform({ radio_presets: true });
    api.events.didFinishLaunching();
    await jest.advanceTimersByTimeAsync(2 * 60 * 1000);

    mockReceivers[HOST] = makeReceiver({ 1: { value: 98.1 } });
    mockBrowsers.at(-1).onUp({ name: 'Lounge', host: HOST, port: 80 });
    await jest.advanceTimersByTimeAsync(2 * 60 * 1000);
    expect(registered(api)).toEqual(['Preset 98']);

    const searches = mockBrowsers.length;
    await jest.advanceTimersByTimeAsync(5 * 60 * 1000);
    expect(mockBrowsers).toHaveLength(searches);
    mockBrowsers.forEach(browser => expect(browser.stop).toHaveBeenCalled());
  });
});

test('a receiver that answers after discovery finished is still registered', async () => {
  const slow = makeReceiver({ 1: { value: 98.1 } });
  slow.getAvailableZones.mockImplementation(() => new Promise(resolve => setTimeout(() => resolve([]), 30 * 1000)));
  mockReceivers[HOST] = slow;
  const { api } = makePlatform({ radio_presets: true, manual_addresses: { Lounge: HOST } });
  api.events.didFinishLaunching();
  await jest.advanceTimersByTimeAsync(60 * 1000);
  expect(registered(api)).toEqual(['Preset 98']);
});

describe('radio presets', () => {
  async function setup(presets, config = {}) {
    const receiver = makeReceiver(presets);
    mockReceivers[HOST] = receiver;
    const { api, platform } = makePlatform({ radio_presets: true, ...config });
    await platform.setupFromService({ name: 'Lounge', host: HOST, port: 80 });
    return { api, platform, receiver, names: platform.accessories.map(accessory => accessory.displayName) };
  }

  test('stations sharing a whole-number frequency each get a switch that tunes to its own preset', async () => {
    const { platform, receiver, names } = await setup({ 1: { value: 98.1 }, 2: { value: 98.5 }, 3: { value: 101.1 }, 4: { value: 680 } });
    expect(names).toEqual(['Preset 98', 'Preset 98.5', 'Preset 101', 'Preset 680']);

    for (const [index, accessory] of platform.accessories.entries()) {
      const { handlers } = accessory.getService('Switch');
      expect(handlers).toHaveLength(1);
      receiver.selectTunerPreset.mockClear();
      const callback = jest.fn();
      await handlers[0](true, callback);
      expect(receiver.selectTunerPreset.mock.calls).toEqual([[String(index + 1)]]);
      expect(callback.mock.calls).toEqual([[null]]);
    }
  });

  test('a whole-number station after one that shares its number is kept', async () => {
    const { names } = await setup({ 1: { value: 98.5 }, 2: { value: 98 } });
    expect(names).toEqual(['Preset 98', 'Preset 98.0']);
  });

  test('the same station saved twice gets one switch', async () => {
    const { platform, names } = await setup({ 1: { value: 98.1 }, 2: { value: 98.1 } });
    expect(names).toEqual(['Preset 98']);
    expect(platform.accessories[0].getService('Switch').handlers).toHaveLength(1);
  });

  test('names by preset number are unchanged', async () => {
    const { names } = await setup({ 1: { value: 98.1 }, 2: { value: 98.5 } }, { preset_num: true });
    expect(names).toEqual(['Preset 1', 'Preset 2']);
  });

  test('HomeKit is answered once, even if answering throws', async () => {
    const { platform } = await setup({ 1: { value: 98.1 } });
    const callback = jest.fn(() => {
      throw new Error('callback already called');
    });
    await platform.accessories[0].getService('Switch').handlers[0](true, callback).catch(() => {});
    expect(callback).toHaveBeenCalledTimes(1);
  });

  test('a receiver error is passed to HomeKit', async () => {
    const { platform, receiver } = await setup({ 1: { value: 98.1 } });
    const error = new Error('offline');
    receiver.selectTunerPreset.mockRejectedValue(error);
    const callback = jest.fn();
    await platform.accessories[0].getService('Switch').handlers[0](true, callback);
    expect(callback.mock.calls).toEqual([[error]]);
  });
});
