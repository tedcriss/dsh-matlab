# Give your AI real MATLAB and Simulink, at last

![MATLAB and Simulink Agentic Toolkit](https://raw.githubusercontent.com/tedcriss/dsh-matlab/main/assets/cover.png)

From a one-line request to writing code, running verification, analyzing data, and plotting, make MATLAB and Simulink the workbench your AI assistant can reach at any time.

## Why choose it?

**The only plugin in the current DSH plugin market that brings in both MathWorks' official MATLAB and Simulink skills and the MATLAB MCP Server.** The skill catalogs give your AI professional working methods, and the MCP server lets it run code, check problems, and execute tests in a local MATLAB — a complete path from idea to result.

- **Official skills, professional edge**: MATLAB covers signal processing, radar, image processing, AI, optimization, and more; Simulink covers model-based design, verification, code generation, and physical modeling. Both come from MathWorks' own repositories.
- **Enable skills as needed**: the MATLAB and Simulink groups each have their own module on the settings page, so you keep only the skills relevant to your work while cutting context usage. This also follows [MathWorks' official recommendation](https://github.com/matlab/matlab-agentic-toolkit#run-matlab-workflows-using-agent-skills) for how agents should work.
- **Less setup, sooner results**: discover your local MATLAB automatically, download the official MCP Server and both skill catalogs on first enable, and update dependencies from the settings page.
- **Downloads you control**: "Download the newest" fetches only what actually changed — a dependency already at its published release is left alone — and a transfer can be cancelled while it runs. Nothing is replaced until the new copy is complete and verified, so a cancelled or failed download never costs you a working install. Download settings offer exactly three modes: **direct**, **prefix acceleration** with one HTTPS prefix, or **use proxy** with an HTTP(S)/SOCKS5 address. Only the fields for the selected mode are shown, each mode follows its one route without silent fallbacks, and errors show the raw cause followed by a Chinese suggestion.
- **Cross-platform, cross-release**: Windows, macOS, and Linux (headless hosts start MATLAB with `nodesktop`), on DSH 0.2.3 through 0.4.x — declared in `engines.dsh` — with an optional on-demand loading mode when the tool list gets large.
- **Shortcut in the conversation**: the MATLAB button left of the composer resets the MCP connection or opens this plugin's detail page. A reset only rebuilds the connection; it never deletes MATLAB, the skill catalogs, or your settings.

## Already installed? Three steps to start

1. **Prepare MATLAB**: the machine needs a working MATLAB R2021a or later, plus the toolboxes your tasks require (Simulink for the Simulink groups).
2. **Open Settings → MATLAB**: wait for the first dependency download to finish and confirm the connection state; if MATLAB isn't found, point it at the install directory manually.
3. **Choose skill groups and save**: the MATLAB and Simulink groups are both on by default; trim them to what your work needs. Each catalog's core group is required. Then just ask for what you need in a conversation.

Try saying to your AI:

> Check the local MATLAB version and installed toolboxes, then generate a noisy sine signal, run a spectral analysis and plot it, and explain the results to me.

Or, with Simulink:

> Build a Simulink model of a first-order plant with a PID controller, simulate it, and plot the step response.

**Now hand it your MATLAB task.**

[Full guide and FAQ](https://github.com/tedcriss/dsh-matlab#readme) · [Report an issue](https://github.com/tedcriss/dsh-matlab/issues)
