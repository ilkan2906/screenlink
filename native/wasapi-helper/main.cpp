// ScreenLink WASAPI helper.
// Захватывает звук ОДНОГО процесса (Windows 10 2004+) и отдаёт сырой PCM в stdout.
//   helper.exe --list        → JSON-список процессов со звуковыми сессиями
//   helper.exe --pid 1234    → захват звука процесса (и его дочерних процессов)
// Формат PCM: 48000 Гц, 2 канала, float32 little-endian, без заголовка.
// В stderr пишется строка "format <rate> <channels> <bits>".

#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif
#include <windows.h>
#include <mmdeviceapi.h>
#include <audioclient.h>
#include <audiopolicy.h>
#include <audioclientactivationparams.h>
#include <propsys.h>
#include <propvarutil.h>
#include <stdio.h>
#include <string>
#include <vector>
#include <set>
#include <cstdlib>
#include <cstring>

#define SL_EXIT_OK 0
#define SL_EXIT_USAGE 2
#define SL_EXIT_DEVICE 3
#define SL_EXIT_ACTIVATE 4
#define SL_EXIT_INIT 5

static void out(const std::string &s) { fwrite(s.data(), 1, s.size(), stdout); fflush(stdout); }

static std::string toUtf8(const std::wstring &w) {
  std::string s;
  int len = WideCharToMultiByte(CP_UTF8, 0, w.c_str(), (int)w.size(), nullptr, 0, nullptr, nullptr);
  if (len > 0) {
    s.resize(len);
    WideCharToMultiByte(CP_UTF8, 0, w.c_str(), (int)w.size(), &s[0], len, nullptr, nullptr);
  }
  return s;
}

static std::string jsonEscape(const std::wstring &w) {
  std::string s = toUtf8(w);
  std::string r;
  for (char c : s) {
    if (c == '"' || c == '\\') {
      r.push_back('\\');
      r.push_back(c);
    } else if ((unsigned char)c < 0x20) {
      r += ' ';
    } else {
      r.push_back(c);
    }
  }
  return r;
}

static std::wstring processName(DWORD pid) {
  std::wstring name = L"?";
  HANDLE h = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, FALSE, pid);
  if (!h) return name;
  wchar_t buf[MAX_PATH];
  DWORD size = MAX_PATH;
  if (QueryFullProcessImageNameW(h, 0, buf, &size)) {
    std::wstring full(buf, size);
    size_t pos = full.find_last_of(L"\\/");
    name = (pos == std::wstring::npos) ? full : full.substr(pos + 1);
  }
  CloseHandle(h);
  return name;
}

static IMMDeviceEnumerator *gEnum = nullptr;

static IMMDevice *defaultRenderDevice() {
  if (!gEnum) {
    CoCreateInstance(__uuidof(MMDeviceEnumerator), nullptr, CLSCTX_ALL, __uuidof(IMMDeviceEnumerator), (void **)&gEnum);
  }
  if (!gEnum) return nullptr;
  IMMDevice *dev = nullptr;
  if (FAILED(gEnum->GetDefaultAudioEndpoint(eRender, eConsole, &dev))) return nullptr;
  return dev;
}

// Процессы, у которых есть звуковые сессии на устройстве по умолчанию.
static int listProcesses() {
  IMMDevice *dev = defaultRenderDevice();
  if (!dev) {
    out("{\"error\":\"нет устройства воспроизведения\"}");
    return SL_EXIT_DEVICE;
  }
  IAudioSessionManager2 *mgr = nullptr;
  if (FAILED(dev->Activate(__uuidof(IAudioSessionManager2), CLSCTX_ALL, nullptr, (void **)&mgr)) || !mgr) {
    dev->Release();
    out("{\"error\":\"не удалось получить менеджер сессий\"}");
    return SL_EXIT_DEVICE;
  }
  IAudioSessionEnumerator *sessions = nullptr;
  if (FAILED(mgr->GetSessionEnumerator(&sessions)) || !sessions) {
    mgr->Release();
    dev->Release();
    out("{\"error\":\"нет перечисления сессий\"}");
    return SL_EXIT_DEVICE;
  }
  int count = 0;
  sessions->GetCount(&count);
  std::set<DWORD> pids;
  for (int i = 0; i < count; i++) {
    IAudioSessionControl *ctrl = nullptr;
    if (FAILED(sessions->GetSession(i, &ctrl)) || !ctrl) continue;
    IAudioSessionControl2 *ctrl2 = nullptr;
    if (SUCCEEDED(ctrl->QueryInterface(__uuidof(IAudioSessionControl2), (void **)&ctrl2)) && ctrl2) {
      DWORD pid = 0;
      if (SUCCEEDED(ctrl2->GetProcessId(&pid)) && pid > 0) pids.insert(pid);
      ctrl2->Release();
    }
    ctrl->Release();
  }
  sessions->Release();
  mgr->Release();
  dev->Release();

  std::string json = "[";
  bool first = true;
  for (DWORD pid : pids) {
    if (pid == GetCurrentProcessId()) continue;
    if (!first) json += ",";
    first = false;
    json += "{\"pid\":" + std::to_string(pid) + ",\"name\":\"" + jsonEscape(processName(pid)) + "\"}";
  }
  json += "]";
  out(json);
  return SL_EXIT_OK;
}

struct ActivationHandler : public IActivateAudioInterfaceCompletionHandler {
  HANDLE done;
  HRESULT result = E_FAIL;
  IAudioClient *client = nullptr;

  ActivationHandler() { done = CreateEventW(nullptr, FALSE, FALSE, nullptr); }
  ~ActivationHandler() {
    if (done) CloseHandle(done);
  }

  HRESULT STDMETHODCALLTYPE ActivateCompleted(IActivateAudioInterfaceAsyncOperation *op) override {
    HRESULT hrActivate = E_FAIL;
    IUnknown *unk = nullptr;
    HRESULT hr = op->GetActivateResult(&hrActivate, &unk);
    if (SUCCEEDED(hr) && SUCCEEDED(hrActivate) && unk) {
      unk->QueryInterface(__uuidof(IAudioClient), (void **)&client);
      unk->Release();
      result = client ? S_OK : E_FAIL;
    } else {
      result = FAILED(hrActivate) ? hrActivate : hr;
    }
    SetEvent(done);
    return S_OK;
  }

  HRESULT STDMETHODCALLTYPE QueryInterface(REFIID riid, void **ppv) override {
    if (!ppv) return E_POINTER;
    if (riid == __uuidof(IUnknown) || riid == __uuidof(IActivateAudioInterfaceCompletionHandler)) {
      *ppv = this;
      AddRef();
      return S_OK;
    }
    *ppv = nullptr;
    return E_NOINTERFACE;
  }
  ULONG STDMETHODCALLTYPE AddRef() override { return 1; }
  ULONG STDMETHODCALLTYPE Release() override { return 1; }
};

static HRESULT activateProcessLoopback(DWORD pid, PROCESS_LOOPBACK_MODE mode, IAudioClient **client) {
  AUDIOCLIENT_ACTIVATION_PARAMS params;
  ZeroMemory(&params, sizeof(params));
  params.ActivationType = AUDIOCLIENT_ACTIVATION_TYPE_PROCESS_LOOPBACK;
  params.ProcessLoopbackParams.TargetProcessId = pid;
  params.ProcessLoopbackParams.ProcessLoopbackMode = mode;

  PROPVARIANT prop;
  PropVariantInit(&prop);
  prop.vt = VT_BLOB;
  prop.blob.cbSize = sizeof(params);
  prop.blob.pBlobData = (BYTE *)&params;

  ActivationHandler *handler = new ActivationHandler();
  IActivateAudioInterfaceAsyncOperation *op = nullptr;
  HRESULT hr = ActivateAudioInterfaceAsync(
      VIRTUAL_AUDIO_DEVICE_PROCESS_LOOPBACK, __uuidof(IAudioClient), &prop, handler, &op);
  if (FAILED(hr)) fprintf(stderr, "ActivateAudioInterfaceAsync hr=0x%08lx\n", (unsigned long)hr);

  if (SUCCEEDED(hr)) {
    WaitForSingleObject(handler->done, 5000);
    if (handler->result == S_OK && handler->client) {
      *client = handler->client;
      handler->client = nullptr;
      hr = S_OK;
    } else {
      hr = handler->result;
    }
  }
  if (handler->client) handler->client->Release();
  if (op) op->Release();
  delete handler;
  return hr;
}

static int captureProcess(DWORD pid, PROCESS_LOOPBACK_MODE mode) {
  IAudioClient *client = nullptr;
  HRESULT hr = activateProcessLoopback(pid, mode, &client);
  if (FAILED(hr) || !client) {
    char msg[512] = {0};
    FormatMessageA(FORMAT_MESSAGE_FROM_SYSTEM | FORMAT_MESSAGE_IGNORE_INSERTS, nullptr, (DWORD)hr, 0, msg,
                   sizeof(msg) - 1, nullptr);
    fprintf(stderr, "activate failed 0x%08lx: %s (pid %lu)\n", (unsigned long)hr, msg, (unsigned long)pid);
    return SL_EXIT_ACTIVATE;
  }

  WAVEFORMATEX fmt;
  ZeroMemory(&fmt, sizeof(fmt));
  fmt.wFormatTag = WAVE_FORMAT_IEEE_FLOAT;
  fmt.nChannels = 2;
  fmt.nSamplesPerSec = 48000;
  fmt.wBitsPerSample = 32;
  fmt.nBlockAlign = (WORD)(fmt.nChannels * fmt.wBitsPerSample / 8);
  fmt.nAvgBytesPerSec = fmt.nSamplesPerSec * fmt.nBlockAlign;
  fmt.cbSize = 0;

  hr = client->Initialize(AUDCLNT_SHAREMODE_SHARED, AUDCLNT_STREAMFLAGS_LOOPBACK, 200000, 0, &fmt, nullptr);
  if (FAILED(hr)) {
    fprintf(stderr, "initialize failed 0x%08lx\n", (unsigned long)hr);
    client->Release();
    return SL_EXIT_INIT;
  }

  IAudioCaptureClient *capture = nullptr;
  if (FAILED(client->GetService(__uuidof(IAudioCaptureClient), (void **)&capture)) || !capture) {
    fprintf(stderr, "capture service failed\n");
    client->Release();
    return SL_EXIT_INIT;
  }

  hr = client->Start();
  if (FAILED(hr)) {
    fprintf(stderr, "start failed 0x%08lx\n", (unsigned long)hr);
    capture->Release();
    client->Release();
    return SL_EXIT_INIT;
  }

  fprintf(stderr, "format %d %d %d\n", fmt.nSamplesPerSec, fmt.nChannels, fmt.wBitsPerSample);
  fflush(stderr);

  for (;;) {
    Sleep(10);
    UINT32 packet = 0;
    hr = capture->GetNextPacketSize(&packet);
    while (SUCCEEDED(hr) && packet > 0) {
      BYTE *data = nullptr;
      UINT32 frames = 0;
      DWORD flags = 0;
      hr = capture->GetBuffer(&data, &frames, &flags, nullptr, nullptr);
      if (FAILED(hr)) break;
      const UINT32 bytes = frames * fmt.nBlockAlign;
      if (flags & AUDCLNT_BUFFERFLAGS_SILENT) {
        std::vector<BYTE> zeros(bytes, 0);
        fwrite(zeros.data(), 1, bytes, stdout);
      } else if (data && bytes) {
        fwrite(data, 1, bytes, stdout);
      }
      capture->ReleaseBuffer(frames);
      hr = capture->GetNextPacketSize(&packet);
    }
    fflush(stdout);
    if (ferror(stdout)) break;  // родитель закрыл поток — выходим
  }

  client->Stop();
  capture->Release();
  client->Release();
  return SL_EXIT_OK;
}

int main(int argc, char **argv) {
  CoInitializeEx(nullptr, COINIT_MULTITHREADED);
  int code = SL_EXIT_USAGE;
  bool listed = false;
  DWORD pid = 0;
  PROCESS_LOOPBACK_MODE mode = PROCESS_LOOPBACK_MODE_INCLUDE_TARGET_PROCESS_TREE;
  for (int i = 1; i < argc; i++) {
    if (strcmp(argv[i], "--list") == 0) {
      code = listProcesses();
      listed = true;
    } else if (strcmp(argv[i], "--pid") == 0 && i + 1 < argc) {
      pid = (DWORD)strtoul(argv[i + 1], nullptr, 10);
      mode = PROCESS_LOOPBACK_MODE_INCLUDE_TARGET_PROCESS_TREE;
      i++;
    } else if (strcmp(argv[i], "--exclude") == 0 && i + 1 < argc) {
      pid = (DWORD)strtoul(argv[i + 1], nullptr, 10);
      mode = PROCESS_LOOPBACK_MODE_EXCLUDE_TARGET_PROCESS_TREE;
      i++;
    }
  }
  if (!listed && pid) code = captureProcess(pid, mode);
  if (!listed && !pid) fprintf(stderr, "usage: helper.exe --list | --pid <pid>\n");
  CoUninitialize();
  return code;
}
