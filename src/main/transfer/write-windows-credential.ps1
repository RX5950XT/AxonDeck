param(
  [Parameter(Mandatory = $true)]
  [string]$Target,
  [Parameter(Mandatory = $true)]
  [string]$User
)

$ErrorActionPreference = 'Stop'

$source = @'
using System;
using System.Runtime.InteropServices;

public static class AxonDeckCredentialWriter {
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  public struct CREDENTIAL {
    public UInt32 Flags;
    public UInt32 Type;
    public string TargetName;
    public string Comment;
    public System.Runtime.InteropServices.ComTypes.FILETIME LastWritten;
    public UInt32 CredentialBlobSize;
    public IntPtr CredentialBlob;
    public UInt32 Persist;
    public UInt32 AttributeCount;
    public IntPtr Attributes;
    public string TargetAlias;
    public string UserName;
  }

  [DllImport("Advapi32.dll", EntryPoint = "CredWriteW", CharSet = CharSet.Unicode, SetLastError = true)]
  private static extern bool CredWrite(ref CREDENTIAL credential, UInt32 flags);

  public static bool Write(string target, string user, byte[] secret) {
    CREDENTIAL credential = new CREDENTIAL();
    credential.Type = 1;
    credential.TargetName = target;
    credential.UserName = user;
    credential.Persist = 2;
    credential.CredentialBlobSize = (UInt32)secret.Length;
    credential.CredentialBlob = Marshal.AllocHGlobal(secret.Length);
    try {
      Marshal.Copy(secret, 0, credential.CredentialBlob, secret.Length);
      return CredWrite(ref credential, 0);
    } finally {
      Marshal.FreeHGlobal(credential.CredentialBlob);
    }
  }
}
'@

try {
  Add-Type -TypeDefinition $source -Language CSharp
  $secret = [Convert]::FromBase64String([Console]::In.ReadToEnd().Trim())
  if (-not [AxonDeckCredentialWriter]::Write($Target, $User, $secret)) { throw 'write failed' }
} catch {
  [Console]::Error.WriteLine('Credential write failed')
  exit 1
}
