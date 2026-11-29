# ioBroker.xiaomi-humidifier

[Polski](#polski) | [English](#english)

---

## Polski

Adapter ioBroker do **lokalnego** sterowania nawilżaczem **Xiaomi Mi Smart Antibacterial Humidifier**
(Deerma, ZNJSQ01DEM, model miIO `deerma.humidifier.jsq`; ten sam zestaw komend obsługuje `jsq1` i `mjjsq`).

Bez chmury Xiaomi i bez dodatkowych zależności: protokół miIO (UDP 54321, AES-128-CBC) jest
zaimplementowany w adapterze na `dgram` + `crypto` z Node.js.

### Wymagania

- nawilżacz podłączony do Wi-Fi w aplikacji Mi Home (jednorazowo, żeby dostał token)
- stały adres IP (rezerwacja DHCP)
- ioBroker z js-controller ≥ 5.0.19, Node.js ≥ 18
- ioBroker i nawilżacz w tej samej podsieci albo routing UDP 54321 między nimi

### Instalacja

```bash
iobroker url https://github.com/KPIotr89/ioBroker.xiaomi-humidifier
iobroker add xiaomi-humidifier
```

Albo w Adminie: *Adaptery → Instaluj z własnego URL → adres repozytorium GitHub*.

### Token

Token (32 znaki hex) generuje urządzenie przy parowaniu z Mi Home; najprościej pobrać go z chmury
narzędziem **Xiaomi Cloud Tokens Extractor**:
<https://github.com/PiotrMachowski/Xiaomi-cloud-tokens-extractor>

1. uruchom extractor na swoim komputerze i zaloguj się kontem Xiaomi (tym z Mi Home),
2. odszukaj na liście nawilżacz (model `deerma.humidifier.jsq` lub podobny) — obok jest IP i token,
3. wklej token w konfiguracji instancji.

Ponowne sparowanie urządzenia w Mi Home **zmienia token** — wtedy trzeba go pobrać jeszcze raz.
Token jest zapisywany zaszyfrowany (`encryptedNative`) i nigdy nie trafia do logu.

### Konfiguracja

| Pole | Domyślnie | Opis |
|---|---|---|
| Adres IP nawilżacza | — | np. `192.168.0.150` |
| Token miIO | — | 32 znaki hex, pole hasła |
| Odpytywanie | `30 s` | minimum 10 s; urządzenie nie wysyła powiadomień |

### Stany

| Obiekt | Typ | R/W | Uwagi |
|---|---|---|---|
| `power` | boolean | rw | włącz/wyłącz |
| `mode` | number 1–4 | rw | 1 = niski, 2 = średni, 3 = wysoki, 4 = automat wg wilgotności docelowej |
| `target_humidity` | number % | rw | 40–70; wartości spoza zakresu są przycinane |
| `humidity` | number % | r | wilgotność zmierzona przez urządzenie |
| `temperature` | number °C | r | temperatura zmierzona przez urządzenie |
| `led` | boolean | rw | podświetlenie wyświetlacza |
| `buzzer` | boolean | rw | sygnał dźwiękowy przycisków |
| `no_water` | boolean | r | brak wody w zbiorniku |
| `tank_removed` | boolean | r | zbiornik zdjęty |
| `last_update` | number | r | czas ostatniego udanego odczytu (unix, **sekundy**) — watchdog dla Loxone |
| `info.connection` | boolean | r | urządzenie odpowiada |
| `info.model` | string | r | z `miIO.info`, np. `deerma.humidifier.jsq` |
| `info.firmware` | string | r | z `miIO.info` |
| `info.protocol` | string | r | `legacy` albo `miot` — który zestaw komend działa |

Zapis z `ack=false` → komenda do urządzenia → natychmiastowy odczyt → stan z `ack=true` i wartością,
którą faktycznie zgłasza nawilżacz. Odrzucona komenda wraca więc do rzeczywistej wartości.

Brak odpowiedzi ustawia `info.connection=false`; ostrzeżenie w logu pojawia się tylko przy zmianie
stanu połączenia (bez powtórek co cykl).

### Protokół

Komendy legacy, jak `AirHumidifierMjjsq` w python-miio:

- odczyt: `get_prop` dla `OnOff_State`, `Humidifier_Gear`, `HumiSet_Value`, `Humidity_Value`,
  `TemperatureValue`, `Led_State`, `TipSound_State`, `waterstatus`, `watertankstatus`
  (po jednej właściwości na zapytanie, tak jak w python-miio),
- zapis: `Set_OnOff`, `Set_HumidifierGears`, `Set_HumiValue`, `SetLedState`, `SetTipSound_Status`.

Jeśli urządzenie odrzuci `get_prop`, a model z `miIO.info` to `deerma.humidifier.jsqs` lub `jsq5`,
adapter przełącza się na MIoT (`get_properties` / `set_properties`, siid/piid z miot-spec.org).
Dla innych modeli loguje czytelny błąd z nazwą modelu.

Test na żywo bez ioBrokera (token tylko w zmiennej środowiskowej):

```bash
XIAOMI_TOKEN=<token> node tools/smoke-test.js 192.168.0.150 --batch --toggle-led
```

### Licencja

MIT © 2026 Piotr Kalbarczyk

---

## English

ioBroker adapter for **local** control of the **Xiaomi Mi Smart Antibacterial Humidifier**
(Deerma, ZNJSQ01DEM, miIO model `deerma.humidifier.jsq`; `jsq1` and `mjjsq` share the command set).

No Xiaomi cloud and no extra runtime dependencies: the miIO protocol (UDP 54321, AES-128-CBC) is
implemented on top of Node's `dgram` + `crypto`.

### Requirements

- humidifier joined to Wi-Fi through the Mi Home app once (that is where the token comes from)
- fixed IP address (DHCP reservation)
- ioBroker with js-controller ≥ 5.0.19, Node.js ≥ 18
- ioBroker and the humidifier on the same subnet, or UDP 54321 routed between them

### Installation

```bash
iobroker url https://github.com/KPIotr89/ioBroker.xiaomi-humidifier
iobroker add xiaomi-humidifier
```

Or in Admin: *Adapters → Install from custom URL → GitHub repository URL*.

### Token

The 32-character hex token is created when the device is paired in Mi Home. The easiest way to get
it is **Xiaomi Cloud Tokens Extractor**: <https://github.com/PiotrMachowski/Xiaomi-cloud-tokens-extractor>

Run it on your computer, log in with the Xiaomi account used in Mi Home, find the humidifier in the
list (IP and token are shown next to it) and paste the token into the instance settings.
Re-pairing the device in Mi Home **changes the token**. The token is stored encrypted
(`encryptedNative`) and is never written to the log.

### Configuration

| Field | Default | Description |
|---|---|---|
| IP address | — | e.g. `192.168.0.150` |
| miIO token | — | 32 hex characters, password field |
| Poll interval | `30 s` | minimum 10 s; the device does not push updates |

### States

| Object | Type | R/W | Notes |
|---|---|---|---|
| `power` | boolean | rw | on/off |
| `mode` | number 1–4 | rw | 1 = low, 2 = medium, 3 = high, 4 = auto (target humidity) |
| `target_humidity` | number % | rw | 40–70, out-of-range values are clamped |
| `humidity` | number % | r | measured by the device |
| `temperature` | number °C | r | measured by the device |
| `led` | boolean | rw | display light |
| `buzzer` | boolean | rw | key beep |
| `no_water` | boolean | r | water tank empty |
| `tank_removed` | boolean | r | water tank removed |
| `last_update` | number | r | last successful read (unix, **seconds**) |
| `info.connection` | boolean | r | device answers |
| `info.model` | string | r | from `miIO.info` |
| `info.firmware` | string | r | from `miIO.info` |
| `info.protocol` | string | r | `legacy` or `miot` |

Writing with `ack=false` sends the command, reads the device back immediately and confirms the state
with `ack=true` and the value the device actually reports. Loss of connection sets
`info.connection=false` and logs a warning only when the connection state changes.

### Protocol

Legacy miIO commands as in python-miio's `AirHumidifierMjjsq` (`get_prop`, one property per request;
`Set_OnOff`, `Set_HumidifierGears`, `Set_HumiValue`, `SetLedState`, `SetTipSound_Status`).
If `get_prop` is rejected and the model is `deerma.humidifier.jsqs` or `jsq5`, the adapter switches
to MIoT `get_properties` / `set_properties`; for other models it logs a readable error.

Live test without ioBroker:

```bash
XIAOMI_TOKEN=<token> node tools/smoke-test.js 192.168.0.150 --batch --toggle-led
```

`npm test` runs the protocol unit tests (packet compared byte-for-byte with python-miio, plus a
loopback simulator on 127.0.0.1) - no device or network needed.

### License

MIT © 2026 Piotr Kalbarczyk
