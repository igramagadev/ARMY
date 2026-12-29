import os, pathlib, plistlib, subprocess, shutil
os.umask(0o077)
root=pathlib.Path(__file__).resolve().parents[1]
label='local.armylyb.checks'
unit=pathlib.Path.home()/'Library/LaunchAgents'/(label+'.plist')
opts=dict(Label=label,WorkingDirectory=str(root),ProgramArguments=[shutil.which("node"),"scripts/weekly-check.mjs"],
    EnvironmentVariables={'PATH':'/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin'},Umask=63,
    RunAtLoad=True,StartCalendarInterval=dict(Weekday=1,Hour=10,Minute=0))
unit.write_bytes(plistlib.dumps(opts))
subprocess.run(['launchctl','bootstrap','gui/'+str(os.getuid()),str(unit)],check=True)
