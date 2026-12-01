# ConsoleOnPC

ConsoleOnPC is a free Windows app that displays PS5 HDMI video and audio from a compatible HDMI-to-USB capture card. Connect your controller to the PS5. Your console runs the game.

## Build on Windows

Install the .NET 10 SDK and Microsoft Edge WebView2 Evergreen. Open PowerShell in this repository and run:

```powershell
dotnet build app/ConsoleCaptureStudio.csproj -c Release -p:RestoreLockedMode=true
dotnet run --project app/ConsoleCaptureStudio.csproj
```

For a renderer smoke test without a console, run the built executable with `--self-test <report.json>` and check that the JSON report contains `"pass": true`.

## Build the installer

Install NSIS to its default location and run:

```powershell
powershell.exe -NoProfile -ExecutionPolicy RemoteSigned -File .\installer\Build.ps1 -CompactOnline
```

The installer appears in `artifacts/`. It downloads Microsoft's WebView2 bootstrapper during the build. Use a disposable Windows user or VM for installation tests because this installer uses the existing ConsoleOnPC installation identity. Local builds use free mode by default. Official update trust and distribution are configured separately.

The build restores Microsoft Edge WebView2 from NuGet under Microsoft's package terms. See the [official download and setup guide](https://consoleonpc.com/guides/console-to-pc/) for hardware and wiring.

## License

ConsoleOnPC source is available under the [MIT License](LICENSE). The names PlayStation and PS5 identify compatible hardware. ConsoleOnPC is an independent project.
