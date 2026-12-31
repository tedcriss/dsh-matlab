# Give your AI real MATLAB and Simulink, at last

![MATLAB and Simulink Agentic Toolkit](https://raw.githubusercontent.com/tedcriss/dsh-matlab/main/assets/cover.png)

From a one-line request to writing code, running verification, analyzing data, and plotting, make MATLAB and Simulink the workbench your AI assistant can reach at any time.

## Why choose it?

**The only plugin in the current DSH plugin market that brings in both MathWorks' official MATLAB and Simulink skills and the MATLAB MCP Server.** The skill catalogs give your AI professional working methods, and the MCP server lets it run code, check problems, and execute tests in a local MATLAB — a complete path from idea to result.

- **Official skills, professional edge**: MATLAB covers signal processing, radar, image processing, AI, optimization, and more; Simulink covers model-based design, verification, code generation, and physical modeling. Both come from MathWorks' own repositories.
- **Enable skills as needed**: the MATLAB and Simulink groups each have their own module on the settings page, so you keep only the skills relevant to your work while cutting context usage. This also follows [MathWorks' official recommendation](https://github.com/matlab/matlab-agentic-toolkit#run-matlab-workflows-using-agent-skills) for how agents should work.
- **Less setup, sooner results**: discover your local MATLAB automatically. Release packages for **Windows x64 and Linux x64** already contain the MCP Server binary and both official skill catalogs, so those installations work on first enable. Every later DSH start compares the managed local versions before mounting: older copies are updated automatically from the bundle, equal or newer copies are kept, and a bottom-right notice reports what was updated. Other platforms fetch the same dependencies on first use. Dependencies can still be cleared, checked, and updated from the settings page.
- **Downloads you control**: "Download the newest" fetches only what actually changed — a dependency already at its published release is left alone — and a transfer can be cancelled while it runs. Nothing is replaced until the new copy is complete and verified, so a cancelled or failed download never costs you a working install. Download settings offer exactly three modes: **direct**, **prefix acceleration** with one HTTPS prefix, or **use proxy** with an HTTP(S)/SOCKS5 address. Only the fields for the selected mode are shown, each mode follows its one route without silent fallbacks, and errors show the raw cause followed by a Chinese suggestion.
- **Cross-platform, cross-release**: Windows, macOS, and Linux (headless hosts start MATLAB with `nodesktop`), on DSH 0.4.x from 0.4.0-rc.1 — verified on 0.4.0-rc.1, 0.4.0-rc.2, and 0.4.1-alpha.1, including the Agent Mode — with an optional on-demand loading mode when the tool list gets large.
- **Shortcut in the conversation**: the MATLAB button left of the composer temporarily disables or re-enables MATLAB for one new conversation, resets the MCP connection, or opens this plugin's detail page. The per-conversation switch is available before the first message: disabling turns the icon grey and removes every MathWorks skill name, MCP tool and schema, on-demand tool catalog, server instruction, and resource-server entry from that conversation. Its system prompt also tells the model to decline all MATLAB and Simulink operations here and direct the user to a new conversation with MATLAB enabled and without temporary disable. Other conversations and other MCP servers keep working. A reset only rebuilds the connection; it never deletes MATLAB, the skill catalogs, or your settings.

## Already installed? Three steps to start

1. **Prepare MATLAB**: the machine needs a working MATLAB R2021a or later, plus the toolboxes your tasks require (Simulink for the Simulink groups).
2. **Open Settings → MATLAB**: confirm the dependency and connection state (on Windows x64 / Linux x64 the release package supplies the dependencies locally; other platforms download them on first use); if MATLAB isn't found, point it at the install directory manually.
3. **Choose skill groups and save**: the MATLAB and Simulink groups are both on by default; trim them to what your work needs. Each catalog's core group is required. Then just ask for what you need in a conversation.

Try saying to your AI:

> Check the local MATLAB version and installed toolboxes, then generate a noisy sine signal, run a spectral analysis and plot it, and explain the results to me.

Or, with Simulink:

> Build a Simulink model of a first-order plant with a PID controller, simulate it, and plot the step response.

**Now hand it your MATLAB task.**

[Full guide and FAQ](https://github.com/tedcriss/dsh-matlab#readme) · [Report an issue](https://github.com/tedcriss/dsh-matlab/issues)
