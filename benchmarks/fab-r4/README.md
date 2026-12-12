# FAB-R4 control board

Project `fab-r4-ctrl-v1`, revision 1. Design review status `pending_ee_review`.

The board is an 80 × 55 mm, 1.6 mm FR-4 benchmark for low-current 24 V bench actuators. It has front and back signal layers, an In1.Cu ground plane, and VM24, V5 and V3V3 distribution areas on In2.Cu. Four 3.2 mm non-plated mounting holes carry 6.5 mm copper and routing keepouts.

- Power sheet covers reverse blocking, TVS clamping, a 5 V buck stage, a 3.3 V LDO, local bypassing and four test pads.
- MCU sheet covers the ESP32-S3 module, local reset and boot controls, USB-C with static sink terminations and ESD protection, UART access, and status LEDs.
- Actuator sheet covers four low-side PWM outputs with recirculation diodes, per-channel shunts and current amplifiers, and hardware enable gating.
- Sensors and safety sheet covers I²C encoder access, two switch inputs with RC filters, and a normally closed external stop loop. Opening the stop loop pulls the gate-enable signal low.

J1's library PCB-edge datum lies on the west edge at Y = 26 mm. The outline origin is the upper-left corner. C1 is the 47 µF, 63 V low-profile input capacitor. KiCad stock STEP models carry nominal geometry where the library supplies a package model.

`benchmark.json` records supplier links, the package and symbol mapping, KiCad source and model digests, the actual route segments, and any generator-unrouted sites. `design-review.json` records the review status. The native verification workflow fills the pours with signed KiCad 10.0.7 and reports actual ERC and DRC findings.

The hosted generator can use the same pinned GitLab library objects through a bounded sparse checkout when `E5_KICAD_GIT_CACHE` is set to an isolated runner directory. The generation receipt identifies the source transport and content hashes.

The bench SPICE checks use the native netlist endpoints for R51/C21 and R8/R9. The first is a driven 10 kΩ / 100 nF RC path. The second scales 24 V to 4.0 V at TP1 and ends at a test pad.

The fixture retains exact upstream bytes for its two board-specific footprint variants. The local ESP32-S3 profile describes the four physical zone layers, and the USB-C profile trims ink outside the routed west edge. Catalog coordinates, pad geometry and STEP files stay tied to the listed packages. The copied and adapted footprint library assets follow the KiCad library license. [KiCad library license](https://www.kicad.org/libraries/license/)

The 0.20 mm minimum board drill retains the ESP32-S3 stock ground pad plating and stays above the published 0.15 mm multilayer drill minimum. The custom routed-via rule still requires 0.30 mm drills and 0.60 mm diameter.

The review must assess buck compensation and transient response, regulator thermal performance, motor current limits, antenna and USB layout, switching waveforms, and the suitability of the stop circuit for any intended machine. The candidate 15 mm bulk capacitor is a mechanical comparison part, and electrical review must account for its different capacitance.

[KiCad 10 CLI and DRC](https://docs.kicad.org/10.0/en/cli/cli.html) · [JLCPCB manufacturing capabilities](https://jlcpcb.com/capabilities/Capabilities?type=1) · [GCT USB-C connector](https://www.digikey.com/en/products/detail/gct/USB4085-GF-A/9859662) · [Espressif ESP32-S3-WROOM-1 datasheet](https://www.espressif.com/sites/default/files/documentation/esp32-s3-wroom-1_wroom-1u_datasheet_en.pdf)
