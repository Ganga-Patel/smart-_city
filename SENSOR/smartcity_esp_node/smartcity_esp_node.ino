/*
 * Smart City Unified Edge Node Firmware (ESP8266 NodeMCU)
 * Merges DHT11/DHT22 + Rain + MQ2 + NEO-6M GPS into a single conflict-free sketch.
 *
 * Pin Map (Conflict-Free):
 *   - DHT Sensor : D3 (GPIO 0)
 *   - Rain DO    : D2 (GPIO 4)  [Active-LOW: 0 = Rain Detected, 1 = Dry]
 *   - MQ-2 DO    : D1 (GPIO 5)  [Active-LOW: 0 = Gas Alert,     1 = Safe]
 *   - NEO-6M RX  : D6 (GPIO 12) <- Connect to GPS TX
 *   - NEO-6M TX  : D5 (GPIO 14) <- Connect to GPS RX
 */

#include <ESP8266WiFi.h>
#include <ESP8266HTTPClient.h>
#include <PubSubClient.h>
#include <SoftwareSerial.h>
#include <TinyGPS++.h>
#include <DHT.h>

#if __has_include("secrets.h")
  #include "secrets.h"
#else
  #include "secrets.h.example"
#endif

// ================= SENSOR PINS =================
#define DHTPIN      D3
#define DHTTYPE     DHT11      // Change to DHT22 if using DHT22 module
#define RAIN_PIN    D2
#define MQ2_PIN     D1         // Moved from D5 to D1 to resolve GPS TX conflict
#define GPS_RX_PIN  12         // D6 on NodeMCU -> GPS TX
#define GPS_TX_PIN  14         // D5 on NodeMCU -> GPS RX

static const uint32_t GPS_BAUD = 9600;
static const unsigned long TELEMETRY_INTERVAL_MS = 5000;

DHT dht(DHTPIN, DHTTYPE);
TinyGPSPlus gps;
SoftwareSerial gpsSerial(GPS_RX_PIN, GPS_TX_PIN);

WiFiClient wifiClient;
PubSubClient mqttClient(wifiClient);

unsigned long lastPublishMs = 0;

void connectWiFi() {
  if (WiFi.status() == WL_CONNECTED) return;

  Serial.print("Connecting to WiFi");
  WiFi.mode(WIFI_STA);
  WiFi.begin(WIFI_SSID, WIFI_PASSWORD);

  unsigned long startAttempt = millis();
  while (WiFi.status() != WL_CONNECTED && millis() - startAttempt < 15000) {
    delay(500);
    Serial.print(".");
  }
  Serial.println();

  if (WiFi.status() == WL_CONNECTED) {
    Serial.print("WiFi Connected. IP: ");
    Serial.println(WiFi.localIP());
  } else {
    Serial.println("WiFi connection timed out; will retry.");
  }
}

void reconnectMQTT() {
  if (mqttClient.connected() || WiFi.status() != WL_CONNECTED) return;
  Serial.print("Connecting to Fog MQTT broker...");
  String clientId = String("smartcity-") + NODE_ID + "-" + String(ESP.getChipId(), HEX);
  if (mqttClient.connect(clientId.c_str())) {
    Serial.println(" connected!");
  } else {
    Serial.print(" failed, rc=");
    Serial.println(mqttClient.state());
  }
}

void postHttpFallback(const String& payload) {
  if (WiFi.status() != WL_CONNECTED) return;
  WiFiClient client;
  HTTPClient http;
  if (http.begin(client, FOG_HTTP_URL)) {
    http.addHeader("Content-Type", "application/json");
    int code = http.POST(payload);
    Serial.print("HTTP Fog fallback status: ");
    Serial.println(code);
    http.end();
  }
}

void setup() {
  Serial.begin(115200);
  delay(500);

  dht.begin();
  pinMode(RAIN_PIN, INPUT);
  pinMode(MQ2_PIN, INPUT);
  gpsSerial.begin(GPS_BAUD);

  connectWiFi();
  mqttClient.setServer(MQTT_BROKER_HOST, MQTT_BROKER_PORT);
  mqttClient.setBufferSize(512);

  Serial.println("Smart City Unified Edge Node Ready.");
}

void loop() {
  // Continuously feed TinyGPS++ from NEO-6M serial stream
  while (gpsSerial.available() > 0) {
    gps.encode(gpsSerial.read());
  }

  connectWiFi();
  reconnectMQTT();
  mqttClient.loop();

  unsigned long now = millis();
  if (now - lastPublishMs < TELEMETRY_INTERVAL_MS) {
    return;
  }
  lastPublishMs = now;

  // Read environmental & hazard sensors
  float temp = dht.readTemperature();
  float hum = dht.readHumidity();
  if (isnan(temp)) temp = 0.0;
  if (isnan(hum)) hum = 0.0;

  int rainRaw = digitalRead(RAIN_PIN); // 0 = rain detected, 1 = dry
  int mq2Raw = digitalRead(MQ2_PIN);   // 0 = gas alert,     1 = normal

  // Read GPS fix (fallback to station defaults if indoor / acquiring fix)
  bool hasFix = gps.location.isValid();
  double lat = hasFix ? gps.location.lat() : DEFAULT_LAT;
  double lon = hasFix ? gps.location.lng() : DEFAULT_LON;
  double altM = gps.altitude.isValid() ? gps.altitude.meters() : 0.0;
  uint32_t sats = gps.satellites.isValid() ? gps.satellites.value() : 0;
  double speedKmh = gps.speed.isValid() ? gps.speed.kmph() : 0.0;

  // Build Canonical Telemetry JSON Payload
  String payload = "{";
  payload += "\"nodeId\":\"" + String(NODE_ID) + "\",";
  payload += "\"layer\":\"edge\",";
  payload += "\"location\":{";
  payload += "\"lat\":" + String(lat, 6) + ",";
  payload += "\"lon\":" + String(lon, 6) + ",";
  payload += "\"altM\":" + String(altM, 1) + ",";
  payload += "\"satellites\":" + String(sats) + ",";
  payload += "\"speedKmh\":" + String(speedKmh, 1) + ",";
  payload += "\"gpsFix\":" + String(hasFix ? "true" : "false");
  payload += "},";
  payload += "\"sensors\":{";
  payload += "\"temperature\":" + String(temp, 2) + ",";
  payload += "\"humidity\":" + String(hum, 2) + ",";
  payload += "\"rainRaw\":" + String(rainRaw) + ",";
  payload += "\"rainDetected\":" + String(rainRaw == 0 ? "true" : "false") + ",";
  payload += "\"mq2Raw\":" + String(mq2Raw) + ",";
  payload += "\"gasAlert\":" + String(mq2Raw == 0 ? "true" : "false");
  payload += "},";
  payload += "\"meta\":{\"firmware\":\"esp8266-unified-v1\",\"ingestPath\":\"mqtt-fog\"}";
  payload += "}";

  Serial.println("Publishing: " + payload);

  if (mqttClient.connected() && mqttClient.publish(MQTT_TOPIC, payload.c_str())) {
    Serial.println("MQTT Fog publish OK");
  } else {
    Serial.println("MQTT unavailable -> using HTTP Fog fallback");
    postHttpFallback(payload);
  }
}
