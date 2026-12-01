using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;

namespace Timegrapher
{
    public static class WindowsMicrophone
    {
        private const int Capture = 1;
        private const uint Active = 1;

        public sealed class Input
        {
            public string id { get; set; }
            public string name { get; set; }
            public string role { get; set; }
            public bool @default { get; set; }
        }

        public static Input[] List()
        {
            var enumerator = (IMMDeviceEnumerator)new MMDeviceEnumerator();
            IMMDeviceCollection devices = null;
            var inputs = new List<Input>();
            try
            {
                string defaultId = DefaultId(enumerator, 0);
                string communicationsId = DefaultId(enumerator, 2);
                enumerator.EnumAudioEndpoints(Capture, Active, out devices);
                uint count;
                devices.GetCount(out count);
                for (uint index = 0; index < count; index++)
                {
                    IMMDevice device;
                    devices.Item(index, out device);
                    try
                    {
                        string id;
                        device.GetId(out id);
                        string name = FriendlyName(device);
                        if (!String.IsNullOrWhiteSpace(name)) inputs.Add(new Input {
                            id = id, name = name, @default = id == defaultId,
                            role = id == communicationsId ? "communications" : null
                        });
                    }
                    finally { Marshal.ReleaseComObject(device); }
                }
                return inputs.ToArray();
            }
            finally
            {
                if (devices != null) Marshal.ReleaseComObject(devices);
                Marshal.ReleaseComObject(enumerator);
            }
        }

        private static string DefaultId(IMMDeviceEnumerator enumerator, int role)
        {
            IMMDevice device = null;
            try
            {
                enumerator.GetDefaultAudioEndpoint(Capture, role, out device);
                string id;
                device.GetId(out id);
                return id;
            }
            catch (COMException) { return null; }
            finally { if (device != null) Marshal.ReleaseComObject(device); }
        }

        private static string FriendlyName(IMMDevice device)
        {
            IPropertyStore properties;
            device.OpenPropertyStore(0, out properties);
            var value = new PropVariant();
            try
            {
                var key = new PropertyKey {
                    FormatId = new Guid("A45C254E-DF1C-4EFD-8020-67D146A850E0"), PropertyId = 14
                };
                properties.GetValue(ref key, out value);
                return value.Type == 31 ? Marshal.PtrToStringUni(value.Pointer) : null;
            }
            finally
            {
                PropVariantClear(ref value);
                Marshal.ReleaseComObject(properties);
            }
        }

        private static IAudioEndpointVolume Volume(string endpoint)
        {
            var enumerator = (IMMDeviceEnumerator)new MMDeviceEnumerator();
            IMMDevice device = null;
            try
            {
                enumerator.GetDevice(endpoint, out device);
                Guid iid = typeof(IAudioEndpointVolume).GUID;
                object controller;
                device.Activate(ref iid, 1, IntPtr.Zero, out controller);
                return (IAudioEndpointVolume)controller;
            }
            finally
            {
                if (device != null) Marshal.ReleaseComObject(device);
                Marshal.ReleaseComObject(enumerator);
            }
        }

        public static float Read(string endpoint)
        {
            var controller = Volume(endpoint);
            try
            {
                float value;
                controller.GetMasterVolumeLevelScalar(out value);
                return value;
            }
            finally { Marshal.ReleaseComObject(controller); }
        }

        public static void Write(string endpoint, float value)
        {
            var controller = Volume(endpoint);
            try { controller.SetMasterVolumeLevelScalar(value, IntPtr.Zero); }
            finally { Marshal.ReleaseComObject(controller); }
        }

        [DllImport("ole32.dll")]
        private static extern int PropVariantClear(ref PropVariant value);

        [StructLayout(LayoutKind.Sequential)]
        private struct PropertyKey
        {
            public Guid FormatId;
            public uint PropertyId;
        }

        [StructLayout(LayoutKind.Explicit, Size = 24)]
        private struct PropVariant
        {
            [FieldOffset(0)] public ushort Type;
            [FieldOffset(8)] public IntPtr Pointer;
        }

        [ComImport, Guid("BCDE0395-E52F-467C-8E3D-C4579291692E")]
        private class MMDeviceEnumerator { }

        [ComImport, Guid("A95664D2-9614-4F35-A746-DE8DB63617E6"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
        private interface IMMDeviceEnumerator
        {
            void EnumAudioEndpoints(int flow, uint stateMask, out IMMDeviceCollection devices);
            void GetDefaultAudioEndpoint(int flow, int role, out IMMDevice device);
            void GetDevice([MarshalAs(UnmanagedType.LPWStr)] string id, out IMMDevice device);
        }

        [ComImport, Guid("0BD7A1BE-7A1A-44DB-8397-CC5392387B5E"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
        private interface IMMDeviceCollection
        {
            void GetCount(out uint count);
            void Item(uint index, out IMMDevice device);
        }

        [ComImport, Guid("D666063F-1587-4E43-81F1-B948E807363F"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
        private interface IMMDevice
        {
            void Activate(ref Guid iid, uint context, IntPtr parameters, [MarshalAs(UnmanagedType.IUnknown)] out object volume);
            void OpenPropertyStore(uint mode, out IPropertyStore properties);
            void GetId([MarshalAs(UnmanagedType.LPWStr)] out string id);
        }

        [ComImport, Guid("886D8EEB-8CF2-4446-8D02-CDBA1DBDCF99"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
        private interface IPropertyStore
        {
            void GetCount(out uint count);
            void GetAt(uint index, out PropertyKey key);
            void GetValue(ref PropertyKey key, out PropVariant value);
        }

        // The unused slots preserve the ordering of the native COM interface.
        [ComImport, Guid("5CDF2C82-841E-4546-9722-0CF74078229A"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
        private interface IAudioEndpointVolume
        {
            void RegisterControlChangeNotify(IntPtr callback);
            void UnregisterControlChangeNotify(IntPtr callback);
            void GetChannelCount(out uint count);
            void SetMasterVolumeLevel(float db, IntPtr context);
            void SetMasterVolumeLevelScalar(float scalar, IntPtr context);
            void GetMasterVolumeLevel(out float db);
            void GetMasterVolumeLevelScalar(out float scalar);
        }
    }
}
