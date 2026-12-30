/**
 * Add-Type compiles through csc.exe, which cannot write its output under a
 * TEMP the system ANSI code page cannot spell (a Chinese account name on an
 * English Windows). For such a TEMP point this PowerShell process at the 8.3
 * name of the same folder for the compile; the caller's TEMP is untouched for
 * everything it later starts. A TEMP the code page can spell (é on cp1252)
 * is left alone, and so is one without a usable 8.3 name: the original is kept
 * and Add-Type tries it, as before, after a warning on stderr.
 */
export const ADD_TYPE_TEMP = String.raw`
$ansi=[Text.Encoding]::Default
foreach($name in 'TEMP','TMP'){
 $dir=[Environment]::GetEnvironmentVariable($name)
 if($dir -and $ansi.GetString($ansi.GetBytes($dir)) -cne $dir){
  try{$short=(New-Object -ComObject Scripting.FileSystemObject).GetFolder($dir).ShortPath}catch{$short=$null}
  if($short -and $ansi.GetString($ansi.GetBytes($short)) -ceq $short){[Environment]::SetEnvironmentVariable($name,$short)}
  else{[Console]::Error.WriteLine("openrig: $name ($dir) cannot be spelled in the ANSI code page and has no 8.3 name; compiling with it as is")}
 }
}
`;

// On Windows Server, CodeDom's default scratch-directory creation can fail
// even with a short TEMP. PowerShell 7 compiles in memory without CodeDom.
export const ADD_TYPE_IN_MEMORY_OPTIONS = ADD_TYPE_TEMP + String.raw`
$openrigAddTypeArgs = @{}
if ((Get-Command Add-Type).Parameters.ContainsKey('CompilerParameters')) {
  $openrigCompiler = New-Object System.CodeDom.Compiler.CompilerParameters
  $null = $openrigCompiler.ReferencedAssemblies.Add('System.dll')
  $null = $openrigCompiler.ReferencedAssemblies.Add('System.Core.dll')
  $openrigCompiler.TempFiles = [System.CodeDom.Compiler.TempFileCollection]::new($env:TEMP, $false)
  $openrigCompiler.GenerateInMemory = $true
  $openrigAddTypeArgs.CompilerParameters = $openrigCompiler
}
`;
export const ADD_TYPE_IN_MEMORY = ADD_TYPE_IN_MEMORY_OPTIONS + "Add-Type @openrigAddTypeArgs -TypeDefinition @'";
