/*
 * Smart City Fog-Based Parking Occupancy Node (ESP8266 + HW-201 IR Sensors)
 * Extends SENSOR/IR/IR.ino with multi-bay debounced MQTT publishing & HTTP Fog fallback.
 *
 * Active-Low HW-201 IR Logic:
 *   - Digital LOW  (0) -> Vehicle / Obstacle Detected (occupied = true)
 *   - Digital HIGH (1) -> Bay Free / Clear            (occupied = false)
 */

#include <ESP8266WiFi.h>
#include <ESP8266HTTPClient.h>
#include <PubSubClient.h>

#if __has_include("secrets.h")
  #include "secrets.h"
#else
  #include "secrets.h.example"
#endif

// Conflict-free NodeMCU pins for 4 parking bays
#define BAY_COUNT 4
static const int BAY_PINS[BAY_COUNT] = { D1, D2, D5, D6 };
static const char* BAY_IDS[BAY_COUNT] = { "A1", "A2", "A3", "A4" };

static const unsigned long DEBOUNCE_MS = 200;
static const unsigned long HEARTBEAT_MS = 30000;

WiFiClient wifiClient;
PubSubClient mqttClient(wifiClient);

int lastStableState[BAY_COUNT];
int lastRawReading[BAY_COUNT];
unsigned long lastChangeMs[BAY_COUNT];
unsigned long lastHeartbeatMs = 0;

void connectWiFi() {
  if (WiFi.status() == WL_CONNECTED) return;
  WiFi.mode(WIFI_STA);
  WiFi.begin(WIFI_SSID, WIFI_PASSWORD);
  unsigned long startAttempt = millis();
  while (WiFi.status() != WL_CONNECTED && millis() - startAttempt < 15000) {
    delay(500);
  }
}

void reconnectMQTT() {
  if (mqttClient.connected() || WiFi.status() != WL_CONNECTED) return;
  String clientId = String("smartcity-parking-") + PARKING_LOT_ID + "-" + String(ESP.getChipId(), HEX);
  mqttClient.connect(clientId.c_str());
}

void postHttpFallback(const String& payload) {
  if (WiFi.status() != WL_CONNECTED) return;
  WiFiClient client;
  HTTPClient http;
  if (http.begin(client, PARKING_HTTP_URL)) {
    http.addHeader("Content-Type", "application/json");
    http.POST(payload);
    http.end();
  }
}

void publishBayEvent(int idx, int rawVal) {
  bool occupied = (rawVal == LOW); // Active-low HW-201 IR sensor
  String slotId = BAY_IDS[idx];
  String topic = String("smartcity/parking/") + PARKING_LOT_ID + "/" + slotId;

  String payload = "{";
  payload += "\"lotId\":\"" + String(PARKING_LOT_ID) + "\",";
  payload += "\"slotId\":\"" + slotId + "\",";
  payload += "\"occupied\":" + String(occupied ? "true" : "false") + ",";
  payload += "\"rawSensor\":" + String(rawVal == LOW ? 0 : 1) + ",";
  payload += "\"sensorType\":\"HW-201-IR\",";
  payload += "\"source\":\"esp8266-mqtt\"";
  payload += "}";

  Serial.println("[" + topic + "] " + payload);

  if (mqttClient.connected() && mqttClient.publish(topic.c_str(), payload.c_str())) {
    Serial.println("MQTT parking publish OK");
  } else {
    postHttpFallback(payload);
  }
}

void setup() {
  Serial.begin(115200);
  delay(300);

  for (int i = 0; i < BAY_COUNT; i++) {
    pinMode(BAY_PINS[i], INPUT);
    int initial = digitalRead(BAY_PINS[i]);
    lastStableState[i] = initial;
    lastRawReading[i] = initial;
    lastChangeMs[i] = millis();
  }

  connectWiFi();
  mqttClient.setServer(MQTT_BROKER_HOST, MQTT_BROKER_PORT);
  mqttClient.setBufferSize(384);

  Serial.println("Smart City IR Parking Node Ready.");
}

void loop() {
  connectWiFi();
  reconnectMQTT();
  mqttClient.loop();

  unsigned long now = millis();

  for (int i = 0; i < BAY_COUNT; i++) {
    int reading = digitalRead(BAY_PINS[i]);
    if (reading != lastRawReading[i]) {
      lastChangeMs[i] = now;
      lastRawReading[i] = reading;
    }

    if ((now - lastChangeMs[i]) >= DEBOUNCE_MS && reading != lastStableState[i]) {
      lastStableState[i] = reading;
      publishBayEvent(i, reading);
    }
  }

  if (now - lastHeartbeatMs >= HEARTBEAT_MS) {
    lastHeartbeatMs = now;
    for (int i = 0; i < BAY_COUNT; i++) {
      publishBayEvent(i, lastStableState[i]);
    }
  }
}
