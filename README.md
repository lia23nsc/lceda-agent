![LCEDA Agent](assets/banner.svg)

English · [简体中文](README.zh-CN.md) · Independent community project · Windows x64 preview

# LCEDA Agent

[Beta 2 · Named model profiles for the research CLI](docs/development/MODEL_PROFILES.md) · Windows downloads remain on beta 1.

[Download Desktop 0.5.0 beta · Windows x64](https://github.com/lia23nsc/lceda-agent/releases/tag/v0.5.0-beta.1) · [Verification results](VALIDATION.md)

**Can the agent catch swapped SWDIO and SWCLK pins before a design reaches the editor?**

LCEDA Agent checks model proposals against hardware constraints, creates supported schematics in LCEDA Professional and compares the connections after saving and reopening the project. Try the STM32F103C8T6 example with Node.js 24.21.0 from the extracted source root.

```sh
node examples/stm32-swd/verify.mjs
```

The verifier compiles [the design and sanitized netlists](examples/stm32-swd/design.json) from a real schematic run. It then swaps pins 3 and 4 of J3 in memory. No API key, model or EDA installation is required.

```text
PASS  12 components | 6 nets | 37 connected | 35 unused | saved and reopened match
PASS  J3 SWDIO / SWCLK swap rejected
```

The swap is a deliberate negative test. The actual planning failures involved VBAT and an extra reset resistor. Two batches were rejected before an EDA write. The third proposal of batch three passed, after 11 Qwen Plus requests in total. The saved schematic had zero ERC errors and warnings. All six nets matched on reopen.

## Three offline checks

Install Node.js 24.21.0 and run these commands in the source root.

| Goal | Command | Expected |
|---|---|---|
| STM32 schematic persistence and a wiring fault | `node examples/stm32-swd/verify.mjs` | Two PASS lines |
| CAN operating range and polarity | `node --test tests/research-can-live.test.ts` | 6 passed |
| Local knowledge and RC constraints | `node --test tests/research-memory.test.ts` | 5 passed |

## Create a schematic in LCEDA

Sign in to LCEDA Professional Desktop on Windows x64. Extract the unsigned desktop archive and run `LCEDA Agent.exe`. Check the editor and model in 模型与环境. If detection fails, set `LCEDA_CLI` to the editor executable and restart. Select STM32 最小系统 and keep the preset to enable DS5319 Rev 20 checks. Editing it switches to general planning. Click 规划方案, review the proposal, then confirm creation of a new project.

The preset uses external 3.3 V, internal HSI, Flash boot and a four-pin SWD header. Model output varies. The recorded run used Qwen Plus. Other providers may fail. Cloud inference may incur charges and receive design data. LCEDA can sync projects to your account. PCB, power-on and debugger operation were not validated for this schematic.

## Additional evidence

- **CAN transceiver** — The initial research needed assistance. The revised workflow checked the operating range, package and pin roles before verifying a real SN65HVD230DR schematic.
- **RC low-pass** — The loaded cutoff was calculated at 159.17 Hz. Importing a verified run reproduced the same wiring with zero model requests for this fixed experiment. Physical response remains untested.
- **Version scope** — Seven-day query caching, verified experience reuse and supply-margin calculations are research CLI features. Desktop 0.5.0 can review existing SHT40, CAN and AND-gate records.

[Validation](VALIDATION.md) · [Research CLI](docs/development/LOCAL-KNOWLEDGE.md) · [Release notes](RELEASE_NOTES.md) · [Desktop build](desktop/README.md) · [Contributing](CONTRIBUTING.md) · [Security](SECURITY.md)

Original code and documentation use [Apache-2.0](LICENSE). EasyEDA Format Skill retains its [MIT license](vendor/easyeda-format-skill-main/LICENSE). Third-party materials remain subject to their own terms.

#嘉立创EDA AI生态热身赛
