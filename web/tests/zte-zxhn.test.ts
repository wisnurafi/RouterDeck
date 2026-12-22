// Fixtures follow the ZTE ZXHN Lua/XML shapes documented for the F670L
// family; values are synthetic. The AES vector was computed from the
// documented getEncode formula with tmp token "st987654321".
import { test } from "node:test";
import assert from "node:assert/strict";
import { constants, generateKeyPairSync, privateDecrypt } from "node:crypto";
import {
  adminPasswordProblem,
  buildAdminPasswordFields,
  buildGuestWifiFields,
  buildParentControlFields,
  buildPolicyFields,
  buildRebootFields,
  buildRuleDeleteFields,
  buildRuleSaveFields,
  buildWifiRadioFields,
  buildWifiUpdateFields,
  decodeEncodedField,
  detectShellCrypto,
  encodeEncodedField,
  encodeFormBody,
  extractToken,
  guestSsidConfigs,
  integrityCheckHeader,
  mainSsidPolicies,
  maskDays,
  parseAdminAccounts,
  parseDevices,
  parseGuestWifi,
  parseMacFilterPolicies,
  parseMacFilterRules,
  parseMainWifiConfigs,
  parseParentControls,
  parsePonOptical,
  parseRouterStatus,
  parseWanStatus,
  parseWifiNetworks,
  parseWifiRadioConfig,
  probeModel,
  randomDigitString,
  rsaEncryptBase64,
  sha256Hex,
  xmlErrorValue,
} from "../src/lib/drivers/zte-zxhn-protocol.ts";

const ok = "<IF_ERRORSTR>SUCC</IF_ERRORSTR>";

test("probeModel reads the login banner", () => {
  assert.equal(probeModel("<div>Welcome to F679L. Please login.</div>"), "F679L");
  assert.equal(probeModel("<div>Welcome to F670L. Please login.</div>"), "F670L");
  assert.equal(probeModel("<div>Some other router</div>"), undefined);
});

test("login password hash is SHA256(password + challenge)", async () => {
  assert.equal(
    await sha256Hex("admin" + "12345678"),
    "3c8872c094682f4c3fcdffdab80a8d351dbeee9b31a29e6ea092b51cf473e732",
  );
});

test("extractToken handles JS assignment, hex escapes and XML", () => {
  assert.equal(extractToken('var _sessionTOKEN = "abc123";', "_sessionTOKEN"), "abc123");
  assert.equal(extractToken(String.raw`var _sessionTmpToken = "\x73\x74\x39";`, "_sessionTmpToken"), "st9");
  assert.equal(
    extractToken("<ajax_response_xml_root><_sessionTOKEN>xmltok</_sessionTOKEN></ajax_response_xml_root>", "_sessionTOKEN"),
    "xmltok",
  );
  assert.equal(extractToken("<html>no token</html>", "_sessionTOKEN"), undefined);
});

test("xmlErrorValue surfaces SessionTimeout", () => {
  assert.equal(
    xmlErrorValue("<ajax_response_xml_root><IF_ERRORSTR>SessionTimeout</IF_ERRORSTR></ajax_response_xml_root>"),
    "SessionTimeout",
  );
  assert.equal(xmlErrorValue(`<ajax_response_xml_root>${ok}</ajax_response_xml_root>`), "SUCC");
});

test("decodeEncodedField decrypts the getEncode AES vector", async () => {
  assert.equal(await decodeEncodedField("6cbEzpP8P5IeInRSYK0Xew==", "st987654321"), "ExamplePass24G!");
  assert.equal(await decodeEncodedField("not-base64!!", "st987654321"), undefined);
});

const WLAN_CLIENTS = `<ajax_response_xml_root>${ok}<OBJ_WLAN_AD_ID>
<Instance><ParaName>AliasName</ParaName><ParaValue>DEV.WIFI.AP1</ParaValue><ParaName>HostName</ParaName><ParaValue>Phone</ParaValue><ParaName>RSSI</ParaName><ParaValue>-65</ParaValue><ParaName>TxRate</ParaName><ParaValue>150000</ParaValue><ParaName>IPAddress</ParaName><ParaValue>192.168.1.20</ParaValue><ParaName>IPV6Address</ParaName><ParaValue></ParaValue><ParaName>MACAddress</ParaName><ParaValue>02:00:00:00:02:01</ParaValue></Instance>
<Instance><ParaName>_InstID</ParaName><ParaValue>DEV.WIFI.AP5.AD2</ParaValue><ParaName>AliasName</ParaName><ParaValue>SSID5</ParaValue><ParaName>HostName</ParaName><ParaValue>Laptop</ParaValue><ParaName>RSSI</ParaName><ParaValue>-52</ParaValue><ParaName>TxRate</ParaName><ParaValue>292000</ParaValue><ParaName>IPAddress</ParaName><ParaValue>192.168.1.21</ParaValue><ParaName>MACAddress</ParaName><ParaValue>02:00:00:00:02:02</ParaValue></Instance>
</OBJ_WLAN_AD_ID></ajax_response_xml_root>`;

const LAN_DEVICES = `<ajax_response_xml_root>${ok}<OBJ_ACCESSDEV_ID>
<Instance><ParaName>HostName</ParaName><ParaValue>Desktop</ParaValue><ParaName>IPAddress</ParaName><ParaValue>192.168.1.10</ParaValue><ParaName>MACAddress</ParaName><ParaValue>02:00:00:00:01:01</ParaValue><ParaName>AliasName</ParaName><ParaValue>LAN1</ParaValue></Instance>
<Instance><ParaName>HostName</ParaName><ParaValue>Phone</ParaValue><ParaName>IPAddress</ParaName><ParaValue>192.168.1.20</ParaValue><ParaName>MACAddress</ParaName><ParaValue>02:00:00:00:02:01</ParaValue></Instance>
</OBJ_ACCESSDEV_ID></ajax_response_xml_root>`;

test("parseDevices merges wired and Wi-Fi, Wi-Fi wins on duplicate MAC", () => {
  const devices = parseDevices(WLAN_CLIENTS, LAN_DEVICES);
  assert.equal(devices.length, 3);
  const phone = devices.find((d) => d.hostname === "Phone");
  assert.equal(phone?.medium, "wifi");
  assert.equal(phone?.band, "2.4GHz");
  assert.equal(phone?.signal, -65);
  assert.equal(phone?.linkMbps, 150);
  const laptop = devices.find((d) => d.hostname === "Laptop");
  assert.equal(laptop?.band, "5GHz");
  const desktop = devices.find((d) => d.hostname === "Desktop");
  assert.equal(desktop?.medium, "wired");
});

const SSID_CONF = `<ajax_response_xml_root>${ok}
<OBJ_WLANAP_ID>
<Instance><ParaName>_InstID</ParaName><ParaValue>DEV.WIFI.AP1</ParaValue><ParaName>WLANViewName</ParaName><ParaValue>DEV.WIFI.RD1</ParaValue><ParaName>Alias</ParaName><ParaValue>SSID1</ParaValue><ParaName>Enable</ParaName><ParaValue>1</ParaValue><ParaName>ESSID</ParaName><ParaValue>HomeWiFi</ParaValue><ParaName>ESSIDHideEnable</ParaName><ParaValue>0</ParaValue><ParaName>VapIsolationEnable</ParaName><ParaValue>1</ParaValue><ParaName>MaxUserNum</ParaName><ParaValue>24</ParaValue><ParaName>BeaconType</ParaName><ParaValue>11i</ParaValue><ParaName>WPAAuthMode</ParaName><ParaValue>PSKAuthentication</ParaValue><ParaName>11iAuthMode</ParaName><ParaValue>PSKAuthentication</ParaValue><ParaName>WPAEncryptType</ParaName><ParaValue>AESEncryption</ParaValue><ParaName>11iEncryptType</ParaName><ParaValue>AESEncryption</ParaValue></Instance>
<Instance><ParaName>_InstID</ParaName><ParaValue>DEV.WIFI.AP2</ParaValue><ParaName>WLANViewName</ParaName><ParaValue>DEV.WIFI.RD1</ParaValue><ParaName>Alias</ParaName><ParaValue>SSID2</ParaValue><ParaName>Enable</ParaName><ParaValue>0</ParaValue><ParaName>ESSID</ParaName><ParaValue>HomeWiFi_Guest</ParaValue><ParaName>ESSIDHideEnable</ParaName><ParaValue>0</ParaValue><ParaName>BeaconType</ParaName><ParaValue>WPAand11i</ParaValue></Instance>
<Instance><ParaName>_InstID</ParaName><ParaValue>DEV.WIFI.AP5</ParaValue><ParaName>WLANViewName</ParaName><ParaValue>DEV.WIFI.RD2</ParaValue><ParaName>Alias</ParaName><ParaValue>SSID5</ParaValue><ParaName>Enable</ParaName><ParaValue>1</ParaValue><ParaName>ESSID</ParaName><ParaValue>HomeWiFi_5G</ParaValue><ParaName>ESSIDHideEnable</ParaName><ParaValue>1</ParaValue><ParaName>BeaconType</ParaName><ParaValue>11iandWPA3</ParaValue></Instance>
</OBJ_WLANAP_ID>
<OBJ_WLANSETTING_ID>
<Instance><ParaName>_InstID</ParaName><ParaValue>DEV.WIFI.RD1</ParaValue><ParaName>Band</ParaName><ParaValue>2.4GHz</ParaValue><ParaName>RadioStatus</ParaName><ParaValue>1</ParaValue></Instance>
<Instance><ParaName>_InstID</ParaName><ParaValue>DEV.WIFI.RD2</ParaValue><ParaName>Band</ParaName><ParaValue>5GHz</ParaValue><ParaName>RadioStatus</ParaName><ParaValue>0</ParaValue></Instance>
</OBJ_WLANSETTING_ID>
<OBJ_WLANPSK_ID>
<Instance><ParaName>_InstID</ParaName><ParaValue>DEV.WIFI.AP1.PSK1</ParaValue><ParaName>KeyPassphrase</ParaName><ParaValue>6cbEzpP8P5IeInRSYK0Xew==</ParaValue></Instance>
<Instance><ParaName>_InstID</ParaName><ParaValue>DEV.WIFI.AP5.PSK1</ParaValue><ParaName>KeyPassphrase</ParaName><ParaValue>RXhhbXBsZVBhc3M1RyE=</ParaValue></Instance>
</OBJ_WLANPSK_ID>
<encode>KeyPassphrase</encode>
</ajax_response_xml_root>`;

test("parseWifiNetworks picks the main SSID per band and decodes passwords", async () => {
  const networks = await parseWifiNetworks(SSID_CONF, "st987654321");
  assert.equal(networks.length, 2);
  assert.equal(networks[0].band, "2.4GHz");
  assert.equal(networks[0].ssid, "HomeWiFi");
  assert.equal(networks[0].password, "ExamplePass24G!");
  assert.equal(networks[0].security, "WPA2-Personal");
  assert.deepEqual(networks[0].editable, { ssid: true, password: true, enabled: true });
  assert.equal(networks[1].band, "5GHz");
  assert.equal(networks[1].ssid, "HomeWiFi_5G");
  assert.equal(networks[1].password, "ExamplePass5G!");
  assert.equal(networks[1].hidden, true);
  assert.equal(networks[1].security, "WPA2/WPA3-Personal");
  assert.equal(networks[1].enabled, false);
});

test("parseWifiNetworks never surfaces undecodable ciphertext as the password", async () => {
  const networks = await parseWifiNetworks(SSID_CONF, "wrong-token");
  assert.equal(networks[0].password, undefined);
});

test("parseRouterStatus and parseWanStatus map the overview fields", () => {
  const status = parseRouterStatus(
    `<ajax_response_xml_root>${ok}<OBJ_DEVINFO_ID><Instance><ParaName>ModelName</ParaName><ParaValue>F679L</ParaValue><ParaName>HardwareVer</ParaName><ParaValue>V9.0</ParaValue><ParaName>SoftwareVer</ParaName><ParaValue>V9.0.10P1N1</ParaValue></Instance></OBJ_DEVINFO_ID><OBJ_CPUMEMUSAGE_ID><Instance><ParaName>CpuUsage1</ParaName><ParaValue>12</ParaValue><ParaName>CpuUsage2</ParaName><ParaValue>8</ParaValue><ParaName>MemUsage</ParaName><ParaValue>41</ParaValue></Instance></OBJ_CPUMEMUSAGE_ID><OBJ_POWERONTIME_ID><Instance><ParaName>PowerOnTime</ParaName><ParaValue>93784</ParaValue></Instance></OBJ_POWERONTIME_ID></ajax_response_xml_root>`,
  );
  assert.equal(status.model, "F679L");
  assert.equal(status.cpuPercent, 10);
  assert.equal(status.memoryPercent, 41);
  assert.equal(status.uptime, "1d 2h 3m");

  const { wan, internet, dns } = parseWanStatus(
    `<ajax_response_xml_root>${ok}<ID_WAN_COMFIG><Instance><ParaName>WANCName</ParaName><ParaValue>1_INTERNET_R_VID_100</ParaValue><ParaName>Addressingtype</ParaName><ParaValue>DHCP</ParaValue><ParaName>ConnStatus</ParaName><ParaValue>Connected</ParaValue><ParaName>IPAddress</ParaName><ParaValue>198.51.100.42</ParaValue><ParaName>GateWay</ParaName><ParaValue>198.51.100.1</ParaValue><ParaName>DNS1</ParaName><ParaValue>1.1.1.1</ParaValue><ParaName>DNS2</ParaName><ParaValue>0.0.0.0</ParaValue><ParaName>UpTime</ParaName><ParaValue>86400</ParaValue></Instance><Instance><ParaName>WANCName</ParaName><ParaValue>2_VOICE_R_VID_200</ParaValue><ParaName>linkMode</ParaName><ParaValue>PPP</ParaValue><ParaName>ConnStatus</ParaName><ParaValue>Unconfigured</ParaValue><ParaName>IPAddress</ParaName><ParaValue>0.0.0.0</ParaValue></Instance></ID_WAN_COMFIG></ajax_response_xml_root>`,
  );
  assert.equal(wan.length, 2);
  assert.equal(internet?.kind, "internet");
  assert.equal(internet?.up, true);
  assert.equal(internet?.vlan, "100");
  assert.deepEqual(dns, ["1.1.1.1"]);
  assert.equal(wan[1].kind, "voice");
  assert.equal(wan[1].ipv4, undefined);

  // F679L names the internet connection INET and lists the TR-069
  // management connection first; the management IP must never win.
  const f679l = parseWanStatus(
    `<ajax_response_xml_root>${ok}<ID_WAN_COMFIG><Instance><ParaName>WANCName</ParaName><ParaValue>2_TR069_MNG_R_VID_69</ParaValue><ParaName>ConnStatus</ParaName><ParaValue>Connected</ParaValue><ParaName>IPAddress</ParaName><ParaValue>10.8.0.2</ParaValue></Instance><Instance><ParaName>WANCName</ParaName><ParaValue>1_INET_R_VID_111</ParaValue><ParaName>ConnStatus</ParaName><ParaValue>Connected</ParaValue><ParaName>IPAddress</ParaName><ParaValue>100.97.0.2</ParaValue></Instance></ID_WAN_COMFIG></ajax_response_xml_root>`,
  );
  assert.equal(f679l.internet?.name, "1_INET_R_VID_111");
  assert.equal(f679l.internet?.ipv4, "100.97.0.2");
});

const MAC_POLICY = `<ajax_response_xml_root>${ok}
<OBJ_WLANSETTING_ID>
<Instance><ParaName>_InstID</ParaName><ParaValue>DEV.WIFI.RD1</ParaValue><ParaName>Band</ParaName><ParaValue>2.4GHz</ParaValue><ParaName>RadioStatus</ParaName><ParaValue>1</ParaValue></Instance>
<Instance><ParaName>_InstID</ParaName><ParaValue>DEV.WIFI.RD2</ParaValue><ParaName>Band</ParaName><ParaValue>5GHz</ParaValue><ParaName>RadioStatus</ParaName><ParaValue>1</ParaValue></Instance>
</OBJ_WLANSETTING_ID>
<OBJ_WLANAP_ID>
<Instance><ParaName>_InstID</ParaName><ParaValue>DEV.WIFI.AP1</ParaValue><ParaName>WLANViewName</ParaName><ParaValue>DEV.WIFI.RD1</ParaValue><ParaName>Alias</ParaName><ParaValue>SSID1</ParaValue><ParaName>ACLPolicy</ParaName><ParaValue>Disabled</ParaValue></Instance>
<Instance><ParaName>_InstID</ParaName><ParaValue>DEV.WIFI.AP2</ParaValue><ParaName>WLANViewName</ParaName><ParaValue>DEV.WIFI.RD1</ParaValue><ParaName>Alias</ParaName><ParaValue>SSID2</ParaValue><ParaName>ACLPolicy</ParaName><ParaValue>Allow</ParaValue></Instance>
<Instance><ParaName>_InstID</ParaName><ParaValue>DEV.WIFI.AP5</ParaValue><ParaName>WLANViewName</ParaName><ParaValue>DEV.WIFI.RD2</ParaValue><ParaName>Alias</ParaName><ParaValue>SSID5</ParaValue><ParaName>ACLPolicy</ParaName><ParaValue>Ban</ParaValue></Instance>
</OBJ_WLANAP_ID>
</ajax_response_xml_root>`;

const MAC_RULES = `<ajax_response_xml_root>${ok}<OBJ_ACLCFG_ID>
<Instance><ParaName>_InstID</ParaName><ParaValue>DEV.ACL1</ParaValue><ParaName>MACAddress</ParaName><ParaValue>02:00:00:00:04:01</ParaValue><ParaName>Name</ParaName><ParaValue>RouterDeck</ParaValue><ParaName>Interface</ParaName><ParaValue>DEV.WIFI.AP5</ParaValue></Instance>
<Instance><ParaName>_InstID</ParaName><ParaValue>DEV.ACL2</ParaValue><ParaName>MACAddress</ParaName><ParaValue>not-a-mac</ParaValue><ParaName>Name</ParaName><ParaValue>Broken</ParaValue><ParaName>Interface</ParaName><ParaValue>DEV.WIFI.AP1</ParaValue></Instance>
</OBJ_ACLCFG_ID></ajax_response_xml_root>`;

test("MAC filter policies and rules parse, main SSIDs are AP1/AP5", () => {
  const policies = parseMacFilterPolicies(MAC_POLICY);
  assert.equal(policies.length, 3);
  assert.deepEqual(
    mainSsidPolicies(policies).map((p) => [p.ssidId, p.mode]),
    [
      ["DEV.WIFI.AP1", "Disabled"],
      ["DEV.WIFI.AP5", "Ban"],
    ],
  );
  const rules = parseMacFilterRules(MAC_RULES);
  assert.equal(rules.length, 1);
  assert.equal(rules[0].mac, "02:00:00:00:04:01");
  assert.equal(rules[0].interfaceId, "DEV.WIFI.AP5");
});

test("policy write preserves untouched SSIDs, rule writes match the wire shape", () => {
  const policies = parseMacFilterPolicies(MAC_POLICY);
  const fields = buildPolicyFields(policies, new Set(["DEV.WIFI.AP1", "DEV.WIFI.AP5"]), "Ban");
  assert.equal(
    encodeFormBody(fields),
    "IF_ACTION=Apply&_InstNum=3" +
      "&_InstID_0=DEV.WIFI.AP1&ACLPolicy_0=Ban" +
      "&_InstID_1=DEV.WIFI.AP2&ACLPolicy_1=Allow" +
      "&_InstID_2=DEV.WIFI.AP5&ACLPolicy_2=Ban",
  );
  assert.equal(
    encodeFormBody(buildRuleSaveFields("02:00:00:00:04:01", "DEV.WIFI.AP1")),
    "IF_ACTION=Apply&_InstID=-1&MACAddress=02%3A00%3A00%3A00%3A04%3A01&Name=RouterDeck&Interface=DEV.WIFI.AP1",
  );
  assert.equal(encodeFormBody(buildRuleDeleteFields("DEV.ACL1")), "IF_ACTION=Delete&_InstID=DEV.ACL1");
});

test("detectShellCrypto reads commConf, markers and plaintext shells", () => {
  const shell = `<script>var commConf = JSON.parse('{"getEncode":true,"setEncode":true,"IntegCheck":true}');</script>`;
  assert.equal(detectShellCrypto(shell)?.integCheck, true);
  assert.equal(detectShellCrypto(shell)?.explicit, true);
  const plain = `<script>var commConf = JSON.parse('{"getEncode":false,"setEncode":false,"IntegCheck":false}');</script>`;
  assert.equal(detectShellCrypto(plain)?.integCheck, false);
  assert.equal(detectShellCrypto(plain)?.explicit, true);
  assert.equal(detectShellCrypto("<script>asyEncode(x)</script>")?.integCheck, true);
  // A menuView page without commConf only looks plaintext; that guess must
  // never override a protected shell, so it is not explicit.
  const menuView = detectShellCrypto('<script>var _sessionTOKEN = "t";</script>');
  assert.equal(menuView?.integCheck, false);
  assert.equal(menuView?.explicit, undefined);
  assert.equal(detectShellCrypto(`<ajax_response_xml_root>${ok}</ajax_response_xml_root>`), undefined);
});

test("RSA PKCS1 v1.5 encryption round-trips and signs the Check header", async () => {
  const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const pem = publicKey.export({ type: "spki", format: "pem" }) as string;
  const decrypt = (b64: string) =>
    privateDecrypt({ key: privateKey, padding: constants.RSA_PKCS1_PADDING }, Buffer.from(b64, "base64")).toString();

  const cipher = rsaEncryptBase64(pem, "hello router");
  assert.equal(Buffer.from(cipher, "base64").length, 256);
  assert.equal(decrypt(cipher), "hello router");

  const body = "IF_ACTION=Apply&_sessionTOKEN=tok";
  assert.equal(decrypt(await integrityCheckHeader(body, pem)), await sha256Hex(body));
});

test("encodeEncodedField matches the setEncode AES vectors", async () => {
  // Vectors computed independently with node:crypto AES-256-CBC, zero
  // padding, key = SHA256(cryptoKey), iv = SHA256(cryptoIv)[0..16].
  assert.equal(
    await encodeEncodedField("ExamplePass24G!", "1234567890123456", "6543210987654321"),
    "T9Y2YTLXcN1+zu2+ZZjp5Q==",
  );
  // Longer than one block: CBC chaining must carry across blocks.
  assert.equal(
    await encodeEncodedField("A-very-long-wifi-password-12345", "1234567890123456", "6543210987654321"),
    "ucEQgQUYgb3dWR3iIWNRvz1K7k23EU2tRdpN1NHNitU=",
  );
  assert.equal(await encodeEncodedField("", "1234567890123456", "6543210987654321"), "");
  assert.match(randomDigitString(16), /^\d{16}$/);
});

test("Wi-Fi update fields preserve the current config, only ESSID/passphrase change", () => {
  const configs = parseMainWifiConfigs(SSID_CONF);
  assert.deepEqual(
    configs.map((c) => [c.id, c.band, c.pskId, c.passwordEncoded]),
    [
      ["DEV.WIFI.AP1", "2.4GHz", "DEV.WIFI.AP1.PSK1", true],
      ["DEV.WIFI.AP5", "5GHz", "DEV.WIFI.AP5.PSK1", true],
    ],
  );
  const fields = buildWifiUpdateFields(configs[0], "NewName", "T9Y2YTLXcN1+zu2+ZZjp5Q==", "ZW5jb2RlZA==");
  assert.equal(
    encodeFormBody(fields),
    "IF_ACTION=Apply&_InstID=DEV.WIFI.AP1&_InstID_PSK=DEV.WIFI.AP1.PSK1" +
      "&_PSKCONIG=Y&_WEPCONIG=N&Enable=1&ESSID=NewName&ESSIDHideEnable=0" +
      "&BeaconType=11i&WPAAuthMode=PSKAuthentication&11iAuthMode=PSKAuthentication" +
      "&WPAEncryptType=AESEncryption&11iEncryptType=AESEncryption" +
      "&VapIsolationEnable=1&MaxUserNum=24" +
      "&KeyPassphrase=T9Y2YTLXcN1%2Bzu2%2BZZjp5Q%3D%3D&encode=ZW5jb2RlZA%3D%3D",
  );
  // AP5 has no VapIsolation/MaxUserNum/auth fields in the fixture: the
  // optional pair is omitted, auth/encrypt fall back to PSK/AES, and a
  // plaintext passphrase carries no encode field.
  const plain = buildWifiUpdateFields(configs[1], "HomeWiFi_5G", "ExamplePass5G!");
  const map = new Map(plain);
  assert.equal(map.get("BeaconType"), "11iandWPA3");
  assert.equal(map.get("ESSIDHideEnable"), "1");
  assert.equal(map.get("WPAAuthMode"), "PSKAuthentication");
  assert.equal(map.has("VapIsolationEnable"), false);
  assert.equal(map.has("MaxUserNum"), false);
  assert.equal(map.has("encode"), false);
});

test("open networks are not editable, setEncode comes from commConf", async () => {
  const open = SSID_CONF.replace("<ParaValue>11i</ParaValue>", "<ParaValue>None</ParaValue>");
  const networks = await parseWifiNetworks(open, "st987654321");
  // Name/password stay locked on an open network; the radio switch works.
  assert.deepEqual(networks[0].editable, { ssid: false, password: false, enabled: true });
  assert.equal(networks[0].password, undefined);

  // A disabled SSID locks the radio switch: radio on cannot revive it.
  const disabled = SSID_CONF.replace(
    "<ParaName>Enable</ParaName><ParaValue>1</ParaValue><ParaName>ESSID</ParaName><ParaValue>HomeWiFi</ParaValue>",
    "<ParaName>Enable</ParaName><ParaValue>0</ParaValue><ParaName>ESSID</ParaName><ParaValue>HomeWiFi</ParaValue>",
  );
  const disabledNetworks = await parseWifiNetworks(disabled, "st987654321");
  assert.equal(disabledNetworks[0].editable.enabled, false);

  const shell = `<script>var commConf = JSON.parse('{"getEncode":true,"setEncode":true,"IntegCheck":true}');</script>`;
  assert.equal(detectShellCrypto(shell)?.setEncode, true);
  const plain = `<script>var commConf = JSON.parse('{"getEncode":false,"setEncode":false,"IntegCheck":false}');</script>`;
  assert.equal(detectShellCrypto(plain)?.setEncode, false);
  assert.equal(detectShellCrypto("<script>asyEncode(x)</script>")?.setEncode, undefined);
});


// Shape follows the F679L SSID page: main SSID1/SSID5 plus spare SSIDs
// paired into guest slots (SSID2+SSID6, SSID3+SSID7).
const GUEST_CONF = `<ajax_response_xml_root>${ok}
<OBJ_WLANAP_ID>
<Instance><ParaName>_InstID</ParaName><ParaValue>DEV.WIFI.AP1</ParaValue><ParaName>WLANViewName</ParaName><ParaValue>DEV.WIFI.RD1</ParaValue><ParaName>Enable</ParaName><ParaValue>1</ParaValue><ParaName>ESSID</ParaName><ParaValue>HomeWiFi</ParaValue><ParaName>BeaconType</ParaName><ParaValue>11i</ParaValue></Instance>
<Instance><ParaName>_InstID</ParaName><ParaValue>DEV.WIFI.AP2</ParaValue><ParaName>WLANViewName</ParaName><ParaValue>DEV.WIFI.RD1</ParaValue><ParaName>Enable</ParaName><ParaValue>1</ParaValue><ParaName>ESSID</ParaName><ParaValue>HomeWiFi-Guest</ParaValue><ParaName>ESSIDHideEnable</ParaName><ParaValue>0</ParaValue><ParaName>VapIsolationEnable</ParaName><ParaValue>1</ParaValue><ParaName>MaxUserNum</ParaName><ParaValue>16</ParaValue><ParaName>BeaconType</ParaName><ParaValue>11i</ParaValue><ParaName>WPAEncryptType</ParaName><ParaValue>TKIPandAESEncryption</ParaValue></Instance>
<Instance><ParaName>_InstID</ParaName><ParaValue>DEV.WIFI.AP3</ParaValue><ParaName>WLANViewName</ParaName><ParaValue>DEV.WIFI.RD1</ParaValue><ParaName>Enable</ParaName><ParaValue>0</ParaValue><ParaName>ESSID</ParaName><ParaValue>Spare24</ParaValue><ParaName>BeaconType</ParaName><ParaValue>11i</ParaValue></Instance>
<Instance><ParaName>_InstID</ParaName><ParaValue>DEV.WIFI.AP5</ParaValue><ParaName>WLANViewName</ParaName><ParaValue>DEV.WIFI.RD2</ParaValue><ParaName>Enable</ParaName><ParaValue>1</ParaValue><ParaName>ESSID</ParaName><ParaValue>HomeWiFi_5G</ParaValue><ParaName>BeaconType</ParaName><ParaValue>11i</ParaValue></Instance>
<Instance><ParaName>_InstID</ParaName><ParaValue>DEV.WIFI.AP6</ParaValue><ParaName>WLANViewName</ParaName><ParaValue>DEV.WIFI.RD2</ParaValue><ParaName>Enable</ParaName><ParaValue>1</ParaValue><ParaName>ESSID</ParaName><ParaValue>HomeWiFi-Guest</ParaValue><ParaName>VapIsolationEnable</ParaName><ParaValue>1</ParaValue><ParaName>BeaconType</ParaName><ParaValue>11i</ParaValue></Instance>
<Instance><ParaName>_InstID</ParaName><ParaValue>DEV.WIFI.AP7</ParaValue><ParaName>WLANViewName</ParaName><ParaValue>DEV.WIFI.RD2</ParaValue><ParaName>Enable</ParaName><ParaValue>0</ParaValue><ParaName>ESSID</ParaName><ParaValue>Spare5</ParaValue><ParaName>BeaconType</ParaName><ParaValue>11i</ParaValue></Instance>
</OBJ_WLANAP_ID>
<OBJ_WLANSETTING_ID>
<Instance><ParaName>_InstID</ParaName><ParaValue>DEV.WIFI.RD1</ParaValue><ParaName>Band</ParaName><ParaValue>2.4GHz</ParaValue><ParaName>RadioStatus</ParaName><ParaValue>1</ParaValue></Instance>
<Instance><ParaName>_InstID</ParaName><ParaValue>DEV.WIFI.RD2</ParaValue><ParaName>Band</ParaName><ParaValue>5GHz</ParaValue><ParaName>RadioStatus</ParaName><ParaValue>1</ParaValue></Instance>
</OBJ_WLANSETTING_ID>
<OBJ_WLANPSK_ID>
<Instance><ParaName>_InstID</ParaName><ParaValue>DEV.WIFI.AP2.PSK1</ParaValue><ParaName>KeyPassphrase</ParaName><ParaValue>6cbEzpP8P5IeInRSYK0Xew==</ParaValue></Instance>
<Instance><ParaName>_InstID</ParaName><ParaValue>DEV.WIFI.AP6.PSK1</ParaValue><ParaName>KeyPassphrase</ParaName><ParaValue>6cbEzpP8P5IeInRSYK0Xew==</ParaValue></Instance>
</OBJ_WLANPSK_ID>
<encode>KeyPassphrase</encode>
</ajax_response_xml_root>`;

test("guest slots pair the spare SSIDs beside the main networks", async () => {
  assert.deepEqual(
    guestSsidConfigs(GUEST_CONF).map((slot) => slot.map((c) => c.id)),
    [
      ["DEV.WIFI.AP2", "DEV.WIFI.AP6"],
      ["DEV.WIFI.AP3", "DEV.WIFI.AP7"],
    ],
  );
  const guest = await parseGuestWifi(GUEST_CONF, 0, "st987654321");
  assert.equal(guest?.enabled, true);
  assert.equal(guest?.ssid, "HomeWiFi-Guest");
  assert.equal(guest?.password, "ExamplePass24G!");
  assert.deepEqual(guest?.bands, ["2.4GHz", "5GHz"]);
  assert.deepEqual(guest?.availableBands, ["2.4GHz", "5GHz"]);
  assert.equal(guest?.isolated, true);
  assert.equal(guest?.canIsolate, false);
  assert.equal(guest?.maxDevices, 16);
  assert.equal(guest?.networkSlots, 2);

  const spare = await parseGuestWifi(GUEST_CONF, 1, "st987654321");
  assert.equal(spare?.enabled, false);
  assert.deepEqual(spare?.bands, []);
  assert.equal(await parseGuestWifi(GUEST_CONF, 2, "st987654321"), undefined);
});

test("guest Apply fields match the F679L page capture shape", () => {
  const config = guestSsidConfigs(GUEST_CONF)[0][0];
  const fields = buildGuestWifiFields(config, {
    enabled: true,
    ssid: "RouterDeck-Guest-Test",
    passphrase: "T9Y2YTLXcN1+zu2+ZZjp5Q==",
    encodeValue: "ZW5jb2RlZA==",
  });
  assert.equal(
    encodeFormBody(fields),
    "IF_ACTION=Apply&Enable=1&_InstID=DEV.WIFI.AP2&_WEPCONIG=N&_PSKCONIG=Y" +
      "&BeaconType=11i&WEPAuthMode=None&WPAAuthMode=PSKAuthentication" +
      "&11iAuthMode=PSKAuthentication&WPAEncryptType=TKIPandAESEncryption" +
      "&11iEncryptType=AESEncryption" +
      "&_InstID_WEP0=DEV.WIFI.AP2.WEP1&_InstID_WEP1=DEV.WIFI.AP2.WEP2" +
      "&_InstID_WEP2=DEV.WIFI.AP2.WEP3&_InstID_WEP3=DEV.WIFI.AP2.WEP4" +
      "&_InstID_PSK=DEV.WIFI.AP2.PSK1" +
      "&MasterAuthServerIp=...&BackupAuthServerIp=..." +
      "&MasterAcctServerIp=...&BackupAcctServerIp=..." +
      "&_InstID_GUEST=&_GUEST=N&ESSID=RouterDeck-Guest-Test&ESSIDHideEnable=0" +
      "&EncryptionType=WPA2-PSK-AES" +
      "&KeyPassphrase=T9Y2YTLXcN1%2Bzu2%2BZZjp5Q%3D%3D" +
      "&WEPKeyIndex=1&ShowWEPKey=0" +
      "&Btn_cancel_WLANSSIDConf=&Btn_apply_WLANSSIDConf=&encode=ZW5jb2RlZA%3D%3D",
  );
  // Disabling keeps the stored name/security; only Enable flips.
  const off = new Map(
    buildGuestWifiFields(config, { enabled: false, ssid: "HomeWiFi-Guest", passphrase: "x" }),
  );
  assert.equal(off.get("Enable"), "0");
  assert.equal(off.get("ESSID"), "HomeWiFi-Guest");
  assert.equal(off.has("encode"), false);
});

const RADIO_CONF = `<ajax_response_xml_root>${ok}
<OBJ_WLANSETTING_ID>
<Instance><ParaName>_InstID</ParaName><ParaValue>DEV.WIFI.RD1</ParaValue><ParaName>Band</ParaName><ParaValue>2.4GHz</ParaValue><ParaName>RadioStatus</ParaName><ParaValue>1</ParaValue></Instance>
<Instance><ParaName>_InstID</ParaName><ParaValue>DEV.WIFI.RD2</ParaValue><ParaName>Band</ParaName><ParaValue>5GHz</ParaValue><ParaName>RadioStatus</ParaName><ParaValue>0</ParaValue></Instance>
</OBJ_WLANSETTING_ID>
<OBJ_WLANTIMECFG_ID>
<Instance><ParaName>_InstID</ParaName><ParaValue>DEV.WIFI.TIMER</ParaValue><ParaName>TimerEnable</ParaName><ParaValue>1</ParaValue></Instance>
</OBJ_WLANTIMECFG_ID>
<OBJ_WLANTIME_ID>
<Instance><ParaName>_InstID</ParaName><ParaValue>DEV.WIFI.TIME1</ParaValue><ParaName>TimeStartHour</ParaName><ParaValue>23</ParaValue><ParaName>TimeStartMin</ParaName><ParaValue>30</ParaValue><ParaName>TimeEndHour</ParaName><ParaValue>6</ParaValue><ParaName>TimeEndMin</ParaName><ParaValue>15</ParaValue></Instance>
</OBJ_WLANTIME_ID>
</ajax_response_xml_root>`;

test("radio toggle preserves the other band and the sleep schedule", () => {
  const config = parseWifiRadioConfig(RADIO_CONF);
  assert.deepEqual(config.radios, [
    { id: "DEV.WIFI.RD1", band: "2.4GHz", enabled: true },
    { id: "DEV.WIFI.RD2", band: "5GHz", enabled: false },
  ]);
  // Main SSIDs map to their radios for the toggle.
  assert.deepEqual(
    parseMainWifiConfigs(SSID_CONF).map((c) => [c.id, c.radioId]),
    [
      ["DEV.WIFI.AP1", "DEV.WIFI.RD1"],
      ["DEV.WIFI.AP5", "DEV.WIFI.RD2"],
    ],
  );
  const fields = buildWifiRadioFields(config, "DEV.WIFI.RD2", true);
  assert.equal(
    encodeFormBody(fields!),
    "IF_ACTION=Apply&RadioStatus=&TimerEnable=1" +
      "&_InstID_0=DEV.WIFI.RD1&Band_0=2.4GHz&RadioStatus_0=1" +
      "&_InstID_1=DEV.WIFI.RD2&Band_1=5GHz&RadioStatus_1=1" +
      "&_InstID=IGD&Band=" +
      "&TimeStartHour=23&TimeStartMin=30&TimeEndHour=6&TimeEndMin=15" +
      "&Btn_cancel_WlanBasicAdConf=&Btn_apply_WlanBasicAdConf=",
  );
  assert.equal(buildWifiRadioFields(config, "DEV.WIFI.RD9", true), null);
});

const PARENT_CONF = `<ajax_response_xml_root>${ok}
<OBJ_PARENT_CONTROL_ID>
<Instance><ParaName>_InstID</ParaName><ParaValue>DEV.PCUser1</ParaValue><ParaName>Enable</ParaName><ParaValue>0</ParaValue><ParaName>Name</ParaName><ParaValue>Bedtime</ParaValue><ParaName>ChildId</ParaName><ParaValue>92:62:96:1C:C0:87</ParaValue><ParaName>Week</ParaName><ParaValue>64</ParaValue><ParaName>StartHour</ParaName><ParaValue>3</ParaValue><ParaName>StartMin</ParaName><ParaValue>0</ParaValue><ParaName>EndHour</ParaName><ParaValue>4</ParaValue><ParaName>EndMin</ParaName><ParaValue>59</ParaValue><ParaName>FilterMode</ParaName><ParaValue>NotAllowed</ParaValue></Instance>
</OBJ_PARENT_CONTROL_ID>
</ajax_response_xml_root>`;

test("parental schedule parses and builds the page's exact fields", () => {
  const rules = parseParentControls(PARENT_CONF);
  assert.deepEqual(rules, [
    {
      id: "DEV.PCUser1",
      name: "Bedtime",
      mac: "92:62:96:1c:c0:87",
      enabled: false,
      days: [0],
      start: "03:00",
      end: "04:59",
    },
  ]);
  assert.deepEqual(maskDays(127), [0, 1, 2, 3, 4, 5, 6]);
  const { id: _id, ...input } = rules[0];
  assert.equal(
    encodeFormBody(buildParentControlFields("Apply", "-1", input)),
    "IF_ACTION=Apply&Enable=0&_InstID=-1&ChildId=92%3A62%3A96%3A1c%3Ac0%3A87&Week=64" +
      "&Name=Bedtime&StartHour=3&StartMin=0&EndHour=4&EndMin=59&FilterMode=NotAllowed" +
      "&Btn_cancel_ParentCtrl=&Btn_apply_ParentCtrl=",
  );
  assert.equal(
    encodeFormBody(buildParentControlFields("Delete", rules[0].id, input)).startsWith(
      "IF_ACTION=Delete&Enable=0&_InstID=DEV.PCUser1&",
    ),
    true,
  );
});

test("PON optical telemetry parses, empty answers stay undefined", () => {
  const body = `<ajax_response_xml_root>${ok}
<OBJ_PON_OPTICALPARA_ID>
<Instance><ParaName>RxPower</ParaName><ParaValue>-21.42</ParaValue><ParaName>TxPower</ParaName><ParaValue>2.31</ParaValue><ParaName>Temp</ParaName><ParaValue>46.5</ParaValue></Instance>
</OBJ_PON_OPTICALPARA_ID>
<OBJ_GPONREGSTATUS_ID>
<Instance><ParaName>RegStatus</ParaName><ParaValue>5</ParaValue></Instance>
</OBJ_GPONREGSTATUS_ID>
</ajax_response_xml_root>`;
  assert.deepEqual(parsePonOptical(body), {
    rxPowerDbm: -21.42,
    txPowerDbm: 2.31,
    temperatureC: 46.5,
    status: "O5 Operation",
  });
  assert.equal(parsePonOptical(`<ajax_response_xml_root>${ok}</ajax_response_xml_root>`), undefined);
});

const ACCOUNT_CONF = `<ajax_response_xml_root>${ok}
<OBJ_DEVAUTH_ID>
<Instance><ParaName>_InstID</ParaName><ParaValue>IGD.AU1</ParaValue><ParaName>Enable</ParaName><ParaValue>1</ParaValue><ParaName>Username</ParaName><ParaValue>admin</ParaValue><ParaName>Right</ParaName><ParaValue>1</ParaValue></Instance>
<Instance><ParaName>_InstID</ParaName><ParaValue>IGD.AU2</ParaValue><ParaName>Enable</ParaName><ParaValue>1</ParaValue><ParaName>Username</ParaName><ParaValue>unifiber</ParaValue><ParaName>Right</ParaName><ParaValue>2</ParaValue><ParaName>Keyword</ParaName><ParaValue></ParaValue></Instance>
<Instance><ParaName>_InstID</ParaName><ParaValue>IGD.IDLE</ParaValue><ParaName>IdleTimeout</ParaName><ParaValue>300</ParaValue></Instance>
</OBJ_DEVAUTH_ID>
<encode>Password,NewPassword</encode>
</ajax_response_xml_root>`;

test("admin accounts parse by shape and the Apply matches the F679L capture", () => {
  const accounts = parseAdminAccounts(ACCOUNT_CONF);
  assert.deepEqual(
    accounts.map((a) => [a.id, a.username, a.passwordEncoded]),
    [
      ["IGD.AU1", "admin", true],
      ["IGD.AU2", "unifiber", true],
    ],
  );
  // The idle-timeout instance carries no Username and is not an account.
  const unifiber = accounts[1];
  assert.equal(
    encodeFormBody(
      buildAdminPasswordFields(unifiber, "T9Y2YTLXcN1+zu2+ZZjp5Q==", "Ab3dEf6hIjKlMnOpQrStUv==", "ZW5jb2RlZA=="),
    ),
    "IF_ACTION=Apply&_InstID=IGD.AU2&Right=2&Enable=1&Username=unifiber" +
      "&Password=T9Y2YTLXcN1%2Bzu2%2BZZjp5Q%3D%3D" +
      "&NewPassword=Ab3dEf6hIjKlMnOpQrStUv%3D%3D&Keyword=" +
      "&Btn_cancel_AccountManag=&Btn_apply_AccountManag=&encode=ZW5jb2RlZA%3D%3D",
  );
});

test("admin password rules match the account page", () => {
  assert.match(adminPasswordProblem("Ab1!", "unifiber") ?? "", /at least 8/);
  assert.match(adminPasswordProblem("abcdefgh", "unifiber") ?? "", /mix digits/);
  assert.match(adminPasswordProblem("abcd1234", "unifiber") ?? "", /mix digits/);
  assert.match(adminPasswordProblem("Abc123!x", "Abc123!x") ?? "", /username/);
  assert.match(adminPasswordProblem("x!321cbA", "Abc123!x") ?? "", /username/);
  assert.equal(adminPasswordProblem("Temp-RouterDeck-2026!", "unifiber"), undefined);
});

test("reboot POST matches the F679L capture", () => {
  assert.equal(encodeFormBody(buildRebootFields()), "IF_ACTION=Restart&Btn_restart=");
});
