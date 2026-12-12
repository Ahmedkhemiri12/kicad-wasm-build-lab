export type SheetName = 'power' | 'mcu' | 'actuators' | 'sensors_safety';
export type PinMap = Record<string, string>;
export type Position = readonly [x: number, y: number, angle?: number];
export interface Placement {
  ref: string;
  part: string;
  sheet: SheetName;
  at?: Position;
  pins: PinMap;
}

export const dimensions = { width: 80, height: 55, thickness: 1.6 } as const;
export const copperLayers = [
  { name: 'F.Cu', purpose: 'Signal' }, { name: 'In1.Cu', purpose: 'GND' },
  { name: 'In2.Cu', purpose: 'Power' }, { name: 'B.Cu', purpose: 'Signal' },
] as const;
export const holes = [
  { ref: 'H1', x: 4, y: 4 }, { ref: 'H2', x: 76, y: 4 },
  { ref: 'H3', x: 76, y: 51 }, { ref: 'H4', x: 4, y: 51 },
].map(hole => ({ ...hole, drill: 3.2, keepout: 6.5 }));

export const sheets: Record<SheetName, string> = {
  power: 'Power entry and regulators',
  mcu: 'ESP32-S3, USB and programming',
  actuators: 'Four low-side motor outputs',
  sensors_safety: 'External sensors and hardware stop',
};

export const sharedParts: Record<string, string> = {
  r220: 'lcsc-c17557', r1k: 'lcsc-c17513', r4k7: 'lcsc-c17673', r10k: 'lcsc-c17414',
  c100n: 'lcsc-c1711', c1u: 'lcsc-c77080', c10u: 'lcsc-c1713',
  redLed: 'lcsc-c5831626', greenLed: 'lcsc-c6001420', switch: 'lcsc-c93157',
  header: 'digikey-612-tsw-104-07-g-s-nd', usb: 'digikey-2073-usb4085-gf-act-nd',
};

const placement = (ref: string, part: string, sheet: SheetName, pins: PinMap, at?: Position): Placement =>
  ({ ref, part, sheet, pins, at });
const two = (a: string, b: string): PinMap => ({ 1: a, 2: b });
const power = (ref: string, part: string, at: Position, pins: PinMap) => placement(ref, part, 'power', pins, at);
const mcu = (ref: string, part: string, at: Position, pins: PinMap) => placement(ref, part, 'mcu', pins, at);
const safety = (ref: string, part: string, at: Position, pins: PinMap) => placement(ref, part, 'sensors_safety', pins, at);
const motor = (ref: string, part: string, at: Position, pins: PinMap) => placement(ref, part, 'actuators', pins, at);
const flag = (ref: string, sheet: SheetName, signal: string) => placement(ref, 'flag', sheet, { 1: signal });

export const placementPlan: Placement[] = [
  power('J2', 'terminal', [69.5, 5.9, 180], two('DC_IN_RAW', 'GND')),
  power('D1', 'reverse', [66, 12], two('VM24', 'DC_IN_RAW')),
  power('D2', 'tvs', [74, 16, 90], two('VM24', 'GND')),
  power('C1', 'bulk', [65, 20], two('VM24', 'GND')),
  power('C2', 'c100v', [62, 16], two('VM24', 'GND')),
  // TPS54360B DDA-8: BOOT, VIN, EN, RT/CLK, FB, COMP, GND, SW, PowerPAD.
  power('U1', 'buck', [62, 27], {
    1: 'BUCK_BOOT', 2: 'VM24', 3: 'BUCK_EN', 4: 'BUCK_RT', 5: 'BUCK_FB', 6: 'BUCK_COMP',
    7: 'GND', 8: 'BUCK_SW', 9: 'GND',
  }),
  power('R1', 'r100k', [56.3, 24.25], two('VM24', 'BUCK_EN')),
  power('R2', 'r10k', [56.3, 26.65, 180], two('BUCK_EN', 'GND')),
  power('R3', 'r100k', [56, 27], two('BUCK_RT', 'GND')),
  power('C3', 'c100n', [65, 25], two('BUCK_BOOT', 'BUCK_SW')),
  power('D3', 'flyback', [69, 24], two('BUCK_SW', 'GND')),
  power('L1', 'inductor', [73, 31, 90], two('BUCK_SW', 'V5')),
  power('C4', 'c22u', [72, 38], two('V5', 'GND')),
  power('C5', 'c22u', [76, 38], two('V5', 'GND')),
  power('R4', 'r523', [67, 33], two('V5', 'BUCK_FB')),
  power('R5', 'r10k', [64, 33], two('BUCK_FB', 'GND')),
  power('R6', 'r22k', [57, 34], two('BUCK_COMP', 'BUCK_COMP_RC')),
  power('C6', 'c22n', [60, 34], two('BUCK_COMP_RC', 'GND')),
  power('U2', 'ldo', [67, 45, 90], { 1: 'GND', 2: 'V3V3', 3: 'V5' }),
  power('C7', 'c10u', [71, 46, 90], two('V5', 'GND')),
  power('C8', 'c10u', [63, 45, 90], two('V3V3', 'GND')),
  power('R8', 'r100k', [60, 41], two('VM24', 'VIN_MONITOR')),
  power('R9', 'r20k', [60, 44], two('VIN_MONITOR', 'GND')),
  power('TP1', 'testpoint', [59, 49], { 1: 'VIN_MONITOR' }),
  power('TP2', 'testpoint', [63, 50], { 1: 'V3V3' }),
  power('TP3', 'testpoint', [67, 51], { 1: 'V5' }),
  power('TP4', 'testpoint', [71, 50], { 1: 'GND' }),
  flag('#FLG01', 'power', 'DC_IN_RAW'), flag('#FLG02', 'power', 'VM24'), flag('#FLG03', 'power', 'GND'),
  flag('#FLG04', 'power', 'V5'),

  mcu('J1', 'usb', [6.1, 23.025, 270], {
    A1: 'GND', A4: 'USB_VBUS', A5: 'USB_CC1', A6: 'USB_D_P', A7: 'USB_D_N',
    A9: 'USB_VBUS', A12: 'GND', B1: 'GND', B4: 'USB_VBUS', B5: 'USB_CC2',
    B6: 'USB_D_P', B7: 'USB_D_N', B9: 'USB_VBUS', B12: 'GND', SH: 'GND',
  }),
  mcu('R10', 'r51', [13, 23], two('USB_CC1', 'GND')),
  mcu('R11', 'r51', [13, 27], two('USB_CC2', 'GND')),
  mcu('U4', 'esd', [16, 30], {
    1: 'USB_D_P', 2: 'GND', 3: 'USB_D_N', 4: 'USB_D_N', 5: 'USB_VBUS', 6: 'USB_D_P',
  }),
  flag('#FLG05', 'mcu', 'USB_VBUS'),
  mcu('U3', 'mcu', [34, 41, 180], {
    1: 'GND', 2: 'V3V3', 3: 'MCU_EN', 4: 'M1_CURRENT', 5: 'M2_CURRENT', 6: 'M3_CURRENT',
    7: 'M4_CURRENT', 8: 'LIMIT_A_FILTERED', 9: 'LIMIT_B_FILTERED', 10: 'I2C_SDA', 11: 'I2C_SCL',
    12: 'STATUS_LED', 13: 'USB_D_N', 14: 'USB_D_P', 17: 'M1_PWM', 18: 'M2_PWM', 19: 'M3_PWM',
    20: 'M4_PWM', 23: 'ESTOP_ENABLE', 27: 'MCU_BOOT', 36: 'UART_RX', 37: 'UART_TX', 40: 'GND', 41: 'GND',
  }),
  mcu('R12', 'r10k', [21, 29], two('V3V3', 'MCU_EN')),
  mcu('R13', 'r10k', [47, 42], two('V3V3', 'MCU_BOOT')),
  mcu('C9', 'c1u', [22, 32, 90], two('MCU_EN', 'GND')),
  mcu('C10', 'c100n', [23, 36, 90], two('V3V3', 'GND')),
  mcu('C11', 'c10u', [20, 36, 90], two('V3V3', 'GND')),
  mcu('SW1', 'switch', [12, 39], two('MCU_EN', 'GND')),
  mcu('SW2', 'switch', [3.8, 14], two('MCU_BOOT', 'GND')),
  mcu('J3', 'header', [3.4, 33.3], { 1: 'GND', 2: 'V3V3', 3: 'UART_TX', 4: 'UART_RX' }),
  mcu('R14', 'r1k', [46, 47], two('STATUS_LED', 'STATUS_ANODE')),
  mcu('D4', 'greenLed', [45, 50.9], two('GND', 'STATUS_ANODE')),
  mcu('R15', 'r1k', [47, 54], two('V3V3', 'POWER_ANODE')),
  mcu('D5', 'redLed', [58.7, 53], two('GND', 'POWER_ANODE')),

  motor('U5', 'and', [33, 21.95], {
    1: 'M1_PWM', 2: 'ESTOP_ENABLE', 3: 'M1_ENABLED',
    4: 'M2_PWM', 5: 'ESTOP_ENABLE', 6: 'M2_ENABLED',
    7: 'GND', 8: 'M3_ENABLED', 9: 'M3_PWM', 10: 'ESTOP_ENABLE',
    11: 'M4_ENABLED', 12: 'M4_PWM', 13: 'ESTOP_ENABLE', 14: 'V3V3',
  }),
  motor('C12', 'c100n', [37, 22], two('V3V3', 'GND')),
  motor('U6', 'driver', [20, 19], {
    2: 'M1_ENABLED', 3: 'GND', 4: 'M2_ENABLED', 5: 'M2_DRIVER', 6: 'V5', 7: 'M1_DRIVER',
  }),
  motor('U7', 'driver', [46, 19], {
    2: 'M3_ENABLED', 3: 'GND', 4: 'M4_ENABLED', 5: 'M4_DRIVER', 6: 'V5', 7: 'M3_DRIVER',
  }),
  motor('C13', 'c100n', [22, 23, 90], two('V5', 'GND')),
  motor('C14', 'c100n', [49, 21, 90], two('V5', 'GND')),

  safety('J8', 'header', [76.7, 20.0], { 1: 'V3V3', 2: 'GND', 3: 'I2C_SDA', 4: 'I2C_SCL' }),
  safety('R17', 'r4k7', [23, 46, 90], two('V3V3', 'I2C_SDA')),
  safety('R18', 'r4k7', [25, 46, 90], two('V3V3', 'I2C_SCL')),
  safety('J9', 'header', [63.0, 50.4, 90], { 1: 'GND', 2: 'LIMIT_A_RAW', 3: 'GND', 4: 'LIMIT_B_RAW' }),
  safety('R51', 'r10k', [46, 32], two('LIMIT_A_RAW', 'LIMIT_A_FILTERED')),
  safety('R52', 'r10k', [49, 32, 90], two('V3V3', 'LIMIT_A_RAW')),
  safety('C21', 'c100n', [46, 35], two('LIMIT_A_FILTERED', 'GND')),
  safety('R53', 'r10k', [46, 38], two('LIMIT_B_RAW', 'LIMIT_B_FILTERED')),
  safety('R54', 'r10k', [49, 38, 90], two('V3V3', 'LIMIT_B_RAW')),
  safety('C22', 'c100n', [49, 42], two('LIMIT_B_FILTERED', 'GND')),
  safety('J10', 'header', [49, 24], {
    1: 'V3V3', 2: 'ESTOP_ENABLE', 3: 'GND', 4: 'GND',
  }),
  safety('R55', 'r51', [55, 29, 90], two('ESTOP_ENABLE', 'GND')),
];

for (let channel = 1; channel <= 4; channel++) {
  const x = 13 + (channel - 1) * 13.2;
  const output = 'M' + channel;
  placementPlan.push(
    motor('J' + (channel + 3), 'terminal', [x + 1.75, 5.4, 180], two('VM24', output + '_DRAIN')),
    motor('D' + (channel + 10), 'flyback', [x, 9.5], two('VM24', output + '_DRAIN')),
    motor('Q' + channel, 'mos', [x, 13], { 1: output + '_GATE', 2: output + '_SOURCE', 3: output + '_DRAIN' }),
    motor('R' + (channel + 30), 'r220', [x - 3.5, 13], two(output + '_DRIVER', output + '_GATE')),
    motor('R' + (channel + 34), 'r100k', [x + 3.6, 12], two(output + '_GATE', 'GND')),
    motor('R' + (channel + 40), 'shunt', [x + 3.0, 15], two(output + '_SOURCE', 'GND')),
    motor('U' + (channel + 7), 'sense', [x - 1, 16.8, 90], {
      1: output + '_CURRENT', 2: 'GND', 3: output + '_SOURCE', 4: 'GND', 5: 'V3V3',
    }),
    motor('C' + (channel + 14), 'c100n', [x + 3, 18], two('V3V3', 'GND')),
  );
}

export const spice = {
  debounce: { resistor: 'R51', capacitor: 'C21' },
  divider: { high: 'R8', low: 'R9', inputVolts: 24 },
};
