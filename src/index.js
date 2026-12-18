'use strict';

// const debug = require('debug')('yamaha-home');
const Yamaha = require('yamaha-nodejs');
const bonjour = require('bonjour')();
const { isIPv4 } = require('node:net');

const CachedYamaha = require('./CachedYamaha'); // Import CachedYamaha
const YamahaZone = require('./YamahaZone.js');
const YamahaParty = require('./YamahaParty.js');
const YamahaSpotify = require('./YamahaSpotify.js');
const YamahaInputService = require('./YamahaInputService.js');
const YamahaSwitch = require('./YamahaSwitch.js');
const YamahaAVRAccessory = require('./YamahaAvrAccessory.js');

const sysIds = {};

const PLUGIN_NAME = 'homebridge-yamaha-home';
const PLATFORM_NAME = 'yamaha-home';

const SEARCH_RETRY_PERIOD = 60 * 1000; // How often to look again when no receiver was found

module.exports = (api) => {
  api.registerPlatform(PLUGIN_NAME, PLATFORM_NAME, YamahaAVRPlatform);
};

class YamahaAVRPlatform {
  constructor(log, config, api) {
    this.api = api;
    this.log = log;
    this.config = config;
    this.accessories = [];

    // Configuration properties
    const {
      zone = 'Main',
      play_volume,
      min_volume = -65.0,
      max_volume = -10.0,
      show_input_name = 'no',
      setMainInputTo,
      expected_devices = 100,
      discovery_timeout = 10,
      radio_presets = false,
      preset_num = false,
      manual_addresses = {},
      spotify = false,
      nozones = false,
      party_switch = false,
      inputs_as_accessories = {},
      zone_controllers_only_for = null,
      flush = false,
    } = config;

    this.zone = zone;
    this.playVolume = play_volume;
    this.minVolume = min_volume;
    this.maxVolume = max_volume;
    this.gapVolume = max_volume - min_volume;
    this.showInputName = show_input_name;
    this.setMainInputTo = setMainInputTo;
    this.expectedDevices = expected_devices;
    this.discoveryTimeout = discovery_timeout;
    this.radioPresets = radio_presets;
    this.presetNum = preset_num;
    this.manualAddresses = manual_addresses;
    this.spotifyControls = spotify;
    this.nozones = nozones;
    this.partySwitch = party_switch;
    this.inputAccessories = inputs_as_accessories;
    this.zoneControllersOnlyFor = zone_controllers_only_for;
    this.flush = flush;
    this.receiverCount = 0;

    this.newReceivers = [];
    this.searchingAgain = false;
    this.discoveryFinished = false;

    api.on('didFinishLaunching', this.didFinishLaunching);
  }

  didFinishLaunching = () => {
    if (this.flush) {
      this.log('Flushing cached receivers');
      this.api.unregisterPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, this.accessories);
      this.accessories = [];
    }
    this.log('Getting Yamaha AVR devices.');

    this.searchForReceivers();

    let timeElapsed = 0;
    const checkCyclePeriod = 5000;

    const timeoutFunction = () => {
      if (this.accessories.length >= this.expectedDevices || timeElapsed > this.discoveryTimeout * 1000) {
        if (!this.receiverCount) {
          // The receiver may be off or still starting, so keep Homebridge running and look again
          if (!this.searchingAgain) {
            this.searchingAgain = true;
            this.log.error('No Yamaha AVR devices found. Please check that your receiver is on and your configuration is correct. Looking again every minute.');
          }
          this.searchForReceivers();
          setTimeout(timeoutFunction, SEARCH_RETRY_PERIOD);
          return;
        }

        this.discoveryFinished = true;
        this.browser.stop();
        // ignore max-length on next line
        this.log.success(
          `Discovery finished, found ${this.receiverCount} Yamaha AVR's and creating ${this.newReceivers.length} new HomeKit accessories.  Total accessories: ${this.accessories.length}`,
        );
        this.registerNewReceivers();
        this.statusTimer = setInterval(async () => {
          // debug('Checking status', this.accessories.length);
          for (const accessory of this.accessories) {
            // this.log('Updating status', accessory.displayName, accessory.context.updateStatus?.length);
            if (accessory.context.updateStatus?.length) {
              for (const updateStatus of accessory.context.updateStatus) {
                if (typeof updateStatus === 'function') {
                  await updateStatus.call(this, accessory);
                } else {
                  // this.log.error('Status update not a function for', accessory.displayName);

                }
              }
            }
          }
        }, 10000);
      } else {
        timeElapsed += checkCyclePeriod;
        setTimeout(timeoutFunction, checkCyclePeriod);
      }
    };

    setTimeout(timeoutFunction, checkCyclePeriod);
  };

  searchForReceivers() {
    this.browser?.stop();
    this.browser = bonjour.find({ type: 'http' }, (service) => this.setupFromService(service));

    // Process manually specified devices
    Object.entries(this.manualAddresses).forEach(([name, address]) => {
      this.setupFromService({ name, host: address, port: 80 });
    });
  }

  registerNewReceivers() {
    if (this.newReceivers.length) {
      this.api.registerPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, this.newReceivers);
      this.newReceivers = [];
    }
  }

  configureAccessory(accessory) {
    this.log(`Configuring accessory: ${accessory.displayName}`);
    this.accessories.push(accessory);
  }

  setupFromService = async (service) => {
    // Repeated searches see the same devices every time, so only log those the first time
    const logDetail = this.searchingAgain ? this.log.debug : this.log;
    logDetail.call(this.log, 'Taking a look at:', service.name, service.addresses);

    const ipv4Address = service.addresses?.find(address => isIPv4(address));
    if (ipv4Address) {
      service.host = ipv4Address;
    }

    if (service.port !== 80) {
      return;
    } // yamaha-nodejs only supports port 80

    const yamaha = new Yamaha(service.host);

    try {
      const systemConfig = await yamaha.getSystemConfig().catch(() => null);
      if (systemConfig?.YAMAHA_AV) {
        const cachedYamaha = new CachedYamaha(yamaha, { stdTTL: 30, checkperiod: 60 }); // Cache wrapper
        const yamahaProxy = cachedYamaha.createProxy(); // Cached proxy for API calls
        await this.createReceiver(service.name, yamahaProxy, systemConfig);
      } else {
        const logFailure = this.searchingAgain ? this.log.debug : this.log.warn;
        logFailure.call(this.log, `Failed to fetch system config for ${service.name}. Not a Yamaha AVR.`);
      }
    } catch (error) {
      this.log.error(`Error getting system config for ${service.name}:`, error);
    }

    // A slow receiver can finish after discovery has registered the others
    if (this.discoveryFinished) {
      this.registerNewReceivers();
    }
  };

  createReceiver = async (name, yamaha, sysConfig) => {
    const sysModel = sysConfig.YAMAHA_AV.System[0].Config[0].Model_Name[0];
    const sysId = sysConfig.YAMAHA_AV.System[0].Config[0].System_ID[0];

    if (sysIds[sysId]) {
      this.log(`Duplicate system ID ${sysId} detected. Skipping.`);
      return;
    }
    sysIds[sysId] = true;
    this.receiverCount++;

    this.log(`Found Yamaha ${sysModel} (${sysId}): "${name}"`);

    if (this.nozones) {
      const accessory = new YamahaAVRAccessory(this, name, yamaha, sysConfig);
      if (!this.accessories.find(x => x.UUID === accessory.UUID)) {
        this.newReceivers.push(accessory);
        this.accessories.push(accessory);
      } else {
        this.log.info(`AVR ${name} already exists`);
      }
    }

    if (this.inputAccessories[name]) {
      Object.entries(this.inputAccessories[name]).forEach(([key, inputConfig]) => {
        const inputNumber = parseInt(key);
        const accName = inputConfig.name;
        this.log(`Creating accessory "${accName}" for input ${inputNumber}`);
        const accessory = new YamahaInputService({ log: this.log, config: inputConfig, api: this.api, accessories: this.accessories }, accName, yamaha, sysConfig, inputNumber);
        if (!this.accessories.find(x => x.UUID === accessory.UUID)) {
          this.newReceivers.push(accessory);
          this.accessories.push(accessory);
        } else {
          this.log.info(`Input ${accName} already exists`);
        }
      });
    }

    if (this.partySwitch) {
      const accessory = new YamahaParty(this, name, yamaha, sysConfig);
      if (!this.accessories.find(x => x.UUID === accessory.UUID)) {
        this.newReceivers.push(accessory);
        this.accessories.push(accessory);
      } else {
        this.log.info(`partySwitch ${name} already exists`);
      }
    }

    if (this.spotifyControls) {
      const accessory = new YamahaSpotify(this, name, yamaha, sysConfig);
      if (!this.accessories.find(x => x.UUID === accessory.UUID)) {
        this.newReceivers.push(accessory);
        this.accessories.push(accessory);
      } else {
        this.log.info(`spotifyControls ${name} already exists`);
      }
    }

    const zones = await yamaha.getAvailableZones();
    for (const zone of zones) {
      const basicInfo = await yamaha.getBasicInfo(zone);
      if (basicInfo.getVolume() !== -999) {
        const zoneName = (await yamaha.getZoneConfig(zone))?.YAMAHA_AV?.[zone][0]?.Config[0]?.Name[0]?.Zone[0] || 'Main_Zone';
        if (!this.zoneControllersOnlyFor || this.zoneControllersOnlyFor.includes(zoneName)) {
          this.log.info(`Creating zone controller for ${zoneName}`);
          const accessory = new YamahaZone(this, zoneName, yamaha, sysConfig, zone);
          if (!this.accessories.find(x => x.UUID === accessory.UUID)) {
            this.newReceivers.push(accessory);
            this.accessories.push(accessory);
          } else {
            this.log.info(`Zone controller for ${zoneName} already exists`);
          }
        }
      }
    }

    if (this.radioPresets) {
      const presets = await yamaha.getTunerPresetList();
      const stations = new Set();
      const names = new Set();
      for (const preset in presets) {
        const station = presets[preset].value;
        this.log('Adding preset %s - %s', preset, station, this.presetNum);

        // Preset by number, or by whole-number frequency
        let name = parseInt(this.presetNum ? preset : station).toString();
        if (!this.presetNum) {
          if (stations.has(station)) {
            this.log.info(`Skipping preset ${preset}, ${station} is already an earlier preset`);
            continue;
          }
          stations.add(station);
          if (names.has(name)) {
            // 98.1 and 98.5 are both 98, so use the full frequency for the second one
            name = Number.isInteger(station) ? station.toFixed(1) : station.toString();
          }
          names.add(name);
        }

        const accessory = new YamahaSwitch(this, name, yamaha, sysConfig, preset);
        if (!this.accessories.find(x => x.UUID === accessory.UUID)) {
          this.newReceivers.push(accessory);
          this.accessories.push(accessory);
        } else {
          this.log.info(`radioPresets for ${station} already exists`);
        }
      }
    }
  };
}
