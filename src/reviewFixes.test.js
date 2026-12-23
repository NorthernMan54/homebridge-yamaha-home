const YamahaInputService = require('./YamahaInputService');
const YamahaParty = require('./YamahaParty');
const YamahaZone = require('./YamahaZone');

jest.mock('debug', () => jest.fn(() => jest.fn()));
jest.mock('../package.json', () => ({ version: '1.0.0' }));

function setup(config) {
  const onSets = [];
  const characteristic = {
    onGet: jest.fn().mockReturnThis(),
    onSet: jest.fn((fn) => {
      onSets.push(fn);
      return characteristic;
    }),
    updateValue: jest.fn().mockReturnThis(),
  };
  const service = {
    UUID: 'switch-uuid',
    displayName: 'Whatever Name',
    setCharacteristic: jest.fn().mockReturnThis(),
    getCharacteristic: jest.fn().mockReturnValue(characteristic),
    addCharacteristic: jest.fn().mockReturnValue(characteristic),
    updateCharacteristic: jest.fn().mockReturnThis(),
  };
  const accessory = {
    UUID: 'u',
    context: {},
    services: [service],
    getService: jest.fn().mockReturnValue(service),
    addService: jest.fn().mockReturnValue(service),
  };
  const yamaha = {
    powerOn: jest.fn().mockResolvedValue(true),
    powerOff: jest.fn().mockResolvedValue(true),
    partyModeOn: jest.fn().mockResolvedValue(true),
    partyModeOff: jest.fn().mockResolvedValue(true),
    setMainInputTo: jest.fn().mockResolvedValue(true),
    SendXMLToReceiver: jest.fn().mockResolvedValue(true),
    setVolumeTo: jest.fn().mockResolvedValue(true),
    isOn: jest.fn().mockResolvedValue(true),
    getCurrentInput: jest.fn().mockResolvedValue('HDMI1'),
    getBasicInfo: jest.fn().mockResolvedValue({}),
  };
  const hap = {
    uuid: { generate: jest.fn().mockReturnValue('u') },
    Service: { AccessoryInformation: { UUID: 'info' }, Switch: { UUID: 'switch-uuid' }, Fan: { UUID: 'fan' } },
    Characteristic: { Name: 'Name', Manufacturer: 'M', Model: 'Mo', FirmwareRevision: 'F', SerialNumber: 'S', On: 'On', RotationSpeed: 'R' },
  };
  const ctx = {
    config,
    log: Object.assign(jest.fn(), { info: jest.fn(), error: jest.fn() }),
    api: { hap, platformAccessory: jest.fn(() => accessory) },
    accessories: [],
  };
  const sysConfig = { YAMAHA_AV: { System: [{ Config: [{ System_ID: ['ID'], Model_Name: ['RX'] }] }] } };
  return { ctx, yamaha, sysConfig, accessory, service, characteristic, onSets };
}

describe('input switch', () => {
  it('does not send a scene command when set_scene is not configured', async () => {
    const t = setup({ setInputTo: 'HDMI1' });
    new YamahaInputService(t.ctx, 'TV', t.yamaha, t.sysConfig);
    await t.onSets[0](true);
    expect(t.yamaha.setMainInputTo).toHaveBeenCalledWith('HDMI1');
    expect(t.yamaha.SendXMLToReceiver).not.toHaveBeenCalled();
  });

  it('skips the input change when only set_scene is configured', async () => {
    const t = setup({ set_scene: '3' });
    new YamahaInputService(t.ctx, 'Movie', t.yamaha, t.sysConfig);
    await t.onSets[0](true);
    expect(t.yamaha.setMainInputTo).not.toHaveBeenCalled();
    expect(t.yamaha.SendXMLToReceiver).toHaveBeenCalledWith(expect.stringContaining('Scene 3'));
  });

  async function status(config, name, current) {
    const t = setup(config);
    t.yamaha.getCurrentInput.mockResolvedValue(current);
    const acc = new YamahaInputService(t.ctx, name, t.yamaha, t.sysConfig);
    t.service.displayName = name;
    await YamahaInputService.prototype.getStatus.call({ api: t.ctx.api, log: t.ctx.log }, acc);
    return t.characteristic.updateValue.mock.calls.pop()[0];
  }

  it('is on when the current input matches setInputTo, whatever the name', async () => {
    expect(await status({ setInputTo: 'HDMI2' }, 'Apple TV', 'HDMI2')).toBe(true);
  });

  it('is off when the name contains the current input but setInputTo differs', async () => {
    expect(await status({ setInputTo: 'HDMI2' }, 'Raspberry HDMI1', 'HDMI1')).toBe(false);
  });

  it('checks the scene when the receiver reports one', async () => {
    const t = setup({ setInputTo: 'HDMI3', set_scene: '3' });
    t.yamaha.getCurrentInput.mockResolvedValue('HDMI3');
    t.yamaha.getBasicInfo.mockResolvedValue({ YAMAHA_AV: { Main_Zone: [{ Basic_Status: [{ Scene: [{ Scene_Sel: ['Scene 2'] }] }] }] } });
    const acc = new YamahaInputService(t.ctx, 'Scene 3', t.yamaha, t.sysConfig);
    await YamahaInputService.prototype.getStatus.call({ api: t.ctx.api, log: t.ctx.log }, acc);
    expect(t.characteristic.updateValue).toHaveBeenLastCalledWith(false);
  });
});

describe('party switch', () => {
  it('reports a failure to HomeKit when the receiver is offline', async () => {
    const t = setup({});
    t.yamaha.powerOn.mockRejectedValue(new Error('offline'));
    new YamahaParty(t.ctx, 'Receiver', t.yamaha, t.sysConfig);
    await expect(t.onSets[0](true)).rejects.toThrow('offline');
    expect(t.yamaha.partyModeOn).not.toHaveBeenCalled();
  });
});

describe('zone', () => {
  it('applies play_volume and setMainInputTo when turned on', async () => {
    const t = setup({ play_volume: -48, setMainInputTo: 'HDMI1' });
    new YamahaZone(t.ctx, 'Zone 2', t.yamaha, t.sysConfig, 'Zone_2');
    await t.onSets[0](true);
    expect(t.yamaha.setVolumeTo).toHaveBeenCalledWith(-480, 'Zone_2');
    expect(t.yamaha.setMainInputTo).toHaveBeenCalledWith('HDMI1');
  });
});
