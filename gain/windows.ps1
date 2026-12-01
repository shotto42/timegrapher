$ErrorActionPreference = 'Stop'
[Console]::InputEncoding = [System.Text.UTF8Encoding]::new($false)
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
Add-Type -Path (Join-Path $PSScriptRoot 'WindowsMicrophone.cs')

while ($null -ne ($line = [Console]::ReadLine())) {
    try {
        $request = ConvertFrom-Json -InputObject $line
        switch ($request.action) {
            'list'  { $data = @([Timegrapher.WindowsMicrophone]::List()) }
            'read'  { $data = @([Timegrapher.WindowsMicrophone]::Read($request.endpoint)) }
            'write' { [Timegrapher.WindowsMicrophone]::Write($request.endpoint, [float] $request.levels[0]); $data = $null }
            default { throw 'Unknown microphone gain operation.' }
        }
        $response = @{ data = $data }
    } catch {
        $response = @{ error = $_.Exception.GetBaseException().Message }
    }
    [Console]::WriteLine((ConvertTo-Json -InputObject $response -Compress -Depth 4))
}
