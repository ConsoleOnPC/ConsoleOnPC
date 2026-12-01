using Microsoft.Win32;
using System.Security;
using System.Security.Cryptography;
using System.Text;

namespace ConsoleCaptureStudio;

internal enum TrialStatus { Disabled, Ready, Active, Expired, Unavailable }

internal sealed record TrialAuthorization(TrialStatus Status, TrialGrant? Grant = null)
{
    internal TrialStatus CurrentStatus => Grant is { RemainingMilliseconds: <= 0 } ? TrialStatus.Expired : Status;
}

internal sealed class TrialGrant(TimeProvider clock, long requestStarted, TimeSpan duration)
{
    internal const int DurationSeconds = 1800;

    internal int RemainingMilliseconds =>
        Math.Max(0, (int)(duration - clock.GetElapsedTime(requestStarted)).TotalMilliseconds);
}

internal static class TrialDevice
{
    internal static string? ReadId()
    {
        try
        {
            using var machine = RegistryKey.OpenBaseKey(RegistryHive.LocalMachine, RegistryView.Registry64);
            using var cryptography = machine.OpenSubKey(@"SOFTWARE\Microsoft\Cryptography");
            return HashMachineGuid(cryptography?.GetValue("MachineGuid") as string);
        }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException or SecurityException)
        {
            return null;
        }
    }

    internal static string? HashMachineGuid(string? value) => Guid.TryParse(value, out var guid) && guid != Guid.Empty
        ? Hash("console-capture-studio-trial-v1:" + guid.ToString("D"))
        : null;

    internal static string Hash(string value) => Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(value)));
}
