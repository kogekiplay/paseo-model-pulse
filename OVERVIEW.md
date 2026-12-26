Model Pulse compares independent model responses with a fingerprint reference library and tracks capability scores across manual rounds with the same configuration. It scores responses on the selected Paseo host.

An automatic fingerprint check sends three number-sequence prompts, each in a fresh background session in an empty temporary workspace. Manual checks let you run fingerprint prompts, capability questions covering instruction following, logic, and code reading, or both. A full round uses three or six model requests and may incur provider charges.

## Set up the fingerprint engine

Use Paseo 0.22.4 or later. The selected host needs write access to its plugin data directory. Fingerprint checks also require standalone Node.js 25 or later and npm 11.17.0 or later on that host. If the plugin runs in Electron or its current runtime fails the standalone Node.js requirement, it looks for Node.js 25 or later in standard system locations on macOS and Linux. Model Pulse uses the provider setup already configured in Paseo and needs no separate account or token.

In a visible, unarchived agent, click the Model Pulse control above the composer or enter `/pulse`. If there is no verified engine, this opens the panel. Choose **Download and install** to let the host download `lmfpd`, `lmfpd-sdk`, and their dependencies from `registry.npmjs.org`. The plugin ships the complete dependency lock and installs from it using `npm ci --ignore-scripts`. The engine must pass a local self-test before use. You can skip the download and run capability checks. Installation does not start sampling.

A verified engine already on the host remains available. On startup and about every six hours, the plugin queries the npm registry for version metadata. Engine software packages are downloaded only after you confirm the download. Installing a newer engine also requires a plugin version with a matching dependency lock.

## Run and interpret checks

With an engine ready, click the composer control or enter `/pulse` to run a fingerprint check. The control shows progress, then the closest match when available. Click the result to see details. Enter `/pulse panel` to open manual checks and recent results. For manual rounds, use a fresh session with tools disabled for each question, keep the provider and model settings consistent, and paste the full response or mark the failure. Use the same channel label to build a baseline across comparable rounds.

Automatic sampling requires a readable project and a provider mode the plugin can verify as restricted. The plugin stops if it observes a tool call, a permission request, or a configuration change. Tools that require no approval may still run if the host exposes them. Fingerprint rankings measure similarity to the reference library and cannot verify the identity of the model in the source session. Capability changes across a few questions are a signal to retest under the same settings.

## Data and permissions

The plugin runs with the daemon user's permissions. It reads the source agent's configuration and project metadata for automatic sampling. The configured provider receives the test prompts and may also receive instructions automatically added by the host or provider configuration. Responses arrive in the background sessions, which the plugin archives after the check. Paseo and the provider may retain their records. Pasted responses go to the selected host over Paseo RPC, including when that host is remote.

The fingerprint scorer reads responses from a temporary file created on the host with `0600` permissions. The subprocess has restricted network and file access. The plugin removes the file after scoring. If the plugin process exits unexpectedly, the file may remain. The plugin attempts to clean it up the next time it scores responses in the same engine version directory. Its history stores result summaries, settings, engine versions, and baseline statistics under `$PASEO_HOME/model-pulse/`. Raw responses are excluded from the plugin's history.
