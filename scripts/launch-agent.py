import os, pathlib, plistlib, subprocess, shutil, sys
root=pathlib.Path(__file__).resolve().parents[1]
state=pathlib.Path.home()/'Library/Application Support/armylyb'
state.mkdir(mode=0o700,parents=True,exist_ok=True)
node=shutil.which("node")
if not node: raise SystemExit("Node missing")
label="local.armylyb.bot"
probe="--probe" in sys.argv
if probe: label+=".probe"
unit=pathlib.Path.home()/'Library/LaunchAgents'/(label+'.plist')
destination="gui/"+str(os.getuid())
runargs=[node,"dist/index.js"]
if probe:
    runargs=[node,"-e","require('node:fs').accessSync('data/bot_database.db',6); require('discord.js'); console.log('probe_ok')"]
opts=dict(Label=label,ProgramArguments=runargs,WorkingDirectory=str(root),RunAtLoad=True,
    KeepAlive=not probe,ThrottleInterval=30,ExitTimeOut=20,Umask=63,
    StandardOutPath=str(state/(label+'.out')) if probe else '/dev/null',
    StandardErrorPath=str(state/(label+'.err')),EnvironmentVariables={"NODE_ENV":"production"})
unit.parent.mkdir(exist_ok=True,parents=True)
unit.write_bytes(plistlib.dumps(opts))
unit.chmod(0o600)
subprocess.run(['launchctl','bootstrap',destination,str(unit)],check=True)
