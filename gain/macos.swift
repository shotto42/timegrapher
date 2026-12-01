import AudioToolbox
import CoreAudio
import Foundation

struct GainError: LocalizedError {
    let errorDescription: String?

    init(_ message: String) { errorDescription = message }
}

let system = AudioObjectID(kAudioObjectSystemObject)
let inputScope = kAudioObjectPropertyScopeInput

func sizeOf(_ device: AudioObjectID, _ address: inout AudioObjectPropertyAddress) throws -> UInt32 {
    var size: UInt32 = 0
    guard AudioObjectGetPropertyDataSize(device, &address, 0, nil, &size) == noErr else {
        throw GainError("Could not query the macOS audio device.")
    }
    return size
}

func property(_ device: AudioObjectID, _ selector: AudioObjectPropertySelector) -> String? {
    var address = AudioObjectPropertyAddress(mSelector: selector, mScope: kAudioObjectPropertyScopeGlobal, mElement: 0)
    var value: Unmanaged<CFString>?
    var size = UInt32(MemoryLayout.size(ofValue: value))
    guard AudioObjectGetPropertyData(device, &address, 0, nil, &size, &value) == noErr, let value = value else { return nil }
    return value.takeRetainedValue() as String
}

func deviceIDs() throws -> [AudioDeviceID] {
    var address = AudioObjectPropertyAddress(mSelector: kAudioHardwarePropertyDevices, mScope: kAudioObjectPropertyScopeGlobal, mElement: 0)
    var size = try sizeOf(system, &address)
    var ids = [AudioDeviceID](repeating: 0, count: Int(size) / MemoryLayout<AudioDeviceID>.size)
    if ids.isEmpty { return [] }
    let result = ids.withUnsafeMutableBytes { bytes in
        AudioObjectGetPropertyData(system, &address, 0, nil, &size, bytes.baseAddress!)
    }
    guard result == noErr else { throw GainError("Could not list macOS audio devices.") }
    return ids
}

func defaultInput() -> AudioDeviceID {
    var address = AudioObjectPropertyAddress(mSelector: kAudioHardwarePropertyDefaultInputDevice, mScope: kAudioObjectPropertyScopeGlobal, mElement: 0)
    var value: AudioDeviceID = 0
    var size = UInt32(MemoryLayout.size(ofValue: value))
    _ = AudioObjectGetPropertyData(system, &address, 0, nil, &size, &value)
    return value
}

func channels(_ device: AudioDeviceID) throws -> UInt32 {
    var address = AudioObjectPropertyAddress(mSelector: kAudioDevicePropertyStreamConfiguration, mScope: inputScope, mElement: 0)
    var size = try sizeOf(device, &address)
    guard size >= MemoryLayout<AudioBufferList>.size else { return 0 }
    let data = UnsafeMutableRawPointer.allocate(byteCount: Int(size), alignment: MemoryLayout<AudioBufferList>.alignment)
    defer { data.deallocate() }
    guard AudioObjectGetPropertyData(device, &address, 0, nil, &size, data) == noErr else {
        throw GainError("Could not query the microphone channels.")
    }
    let buffers = UnsafeMutableAudioBufferListPointer(data.assumingMemoryBound(to: AudioBufferList.self))
    return buffers.reduce(0) { $0 + $1.mNumberChannels }
}

func inputs() throws -> [[String: Any]] {
    let preferred = defaultInput()
    return try deviceIDs().compactMap { device in
        guard ((try? channels(device)) ?? 0) > 0,
              let uid = property(device, kAudioDevicePropertyDeviceUID),
              let name = property(device, kAudioObjectPropertyName) else { return nil }
        return ["id": uid, "name": name, "default": device == preferred]
    }
}

func gainAddresses(_ device: AudioDeviceID) throws -> [AudioObjectPropertyAddress] {
    func writable(_ element: UInt32) -> AudioObjectPropertyAddress? {
        var address = AudioObjectPropertyAddress(mSelector: kAudioDevicePropertyVolumeScalar, mScope: inputScope, mElement: element)
        var settable: DarwinBoolean = false
        guard AudioObjectHasProperty(device, &address),
              AudioObjectIsPropertySettable(device, &address, &settable) == noErr,
              settable.boolValue else { return nil }
        return address
    }

    if let master = writable(0) { return [master] }
    let count = try channels(device)
    let addresses = count == 0 ? [] : (1...count).compactMap(writable)
    guard !addresses.isEmpty else { throw GainError("This microphone does not expose writable macOS input gain.") }
    return addresses
}

func readLevels(_ device: AudioDeviceID, _ addresses: [AudioObjectPropertyAddress]) throws -> [Float32] {
    return try addresses.map { entry in
        var address = entry
        var value: Float32 = 0
        var size = UInt32(MemoryLayout.size(ofValue: value))
        guard AudioObjectGetPropertyData(device, &address, 0, nil, &size, &value) == noErr else {
            throw GainError("Could not read macOS input gain.")
        }
        return value
    }
}

func setLevel(_ device: AudioDeviceID, _ entry: AudioObjectPropertyAddress, _ level: Float32) -> OSStatus {
    var address = entry
    var value = level
    return AudioObjectSetPropertyData(device, &address, 0, nil, UInt32(MemoryLayout.size(ofValue: value)), &value)
}

func handle(_ request: [String: Any]) throws -> Any {
    if request["action"] as? String == "list" { return try inputs() }
    guard let uid = request["endpoint"] as? String,
          let device = try deviceIDs().first(where: { property($0, kAudioDevicePropertyDeviceUID) == uid }) else {
        throw GainError("The macOS microphone was disconnected.")
    }
    let addresses = try gainAddresses(device)
    let previous = try readLevels(device, addresses)
    if request["action"] as? String == "read" { return previous }
    guard request["action"] as? String == "write", let levels = request["levels"] as? [NSNumber], levels.count == addresses.count else {
        throw GainError("Invalid macOS input gain operation.")
    }
    for index in addresses.indices {
        guard setLevel(device, addresses[index], levels[index].floatValue) == noErr else {
            for changed in 0..<index { _ = setLevel(device, addresses[changed], previous[changed]) }
            throw GainError("Could not change macOS input gain.")
        }
    }
    return NSNull()
}

while let line = readLine() {
    var response: [String: Any]
    do {
        let object = try JSONSerialization.jsonObject(with: Data(line.utf8))
        guard let request = object as? [String: Any] else { throw GainError("Invalid microphone gain request.") }
        response = ["data": try handle(request)]
    } catch {
        response = ["error": error.localizedDescription]
    }
    if let json = try? JSONSerialization.data(withJSONObject: response) {
        FileHandle.standardOutput.write(json)
        FileHandle.standardOutput.write(Data([10]))
    }
}
