/*
 * Smart City Live Vehicle / City Bus GPS Tracker (ESP8266 + NEO-6M GPS)
 * Publishes live GPS coordinates, speed (km/h), heading/course (deg), and satellite fix
 * to MQTT topic: smartcity/vehicles/<VEHICLE_ID>/gps
 * with HTTP POST fallback to /api/transit/ingest.
 *
 * Conflict-free pin mapping (matching Phase A):
 *   NEO-6M GPS TX -> GPIO12 (D6)
 *   NEO-6M GPS RX -> GPIO14 (D5)
 */

#include <ESP8266WiFi.h>
#include <ESP8266HTTPClient.h>
#include <PubSubClient.h>
#include <SoftwareSerial.h>
#include <TinyGPS++.h>
#include "secrets.h"

#define GPS_RX_PIN 12 // D6
#define GPS_TX_PIN 14 // D5
#define PUBLISH_INTERVAL_MS 3000

SoftwareSerial gpsSerial(GPS_RX_PIN, GPS_TX_PIN);
TinyGPSPlus gps;

WiFiClient wifiClient;
PubSubClient mqttClient(wifiClient);

unsigned long lastPublishMs = 0;

void connectWifi() {
  if (WiFi.status() == WL_CONNECTED) return;
  WiFi.mode(WIFI_STA);
  WiFi.begin(WIFI_SSID, WIFI_PASSWORD);
  int tries = 0;
  while (WiFi.status() != WL_CONNECTED && tries < 20) {
    delay(500);
    tries++;
  }
}

void connectMqtt() {
  if (mqttClient.connected() || WiFi.status() != WL_CONNECTED) return;
  mqttClient.setServer(MQTT_BROKER, MQTT_PORT);
  String clientId = String("smartcity-bus-") + VEHICLE_ID + "-" + String(ESP.getChipId(), HEX);
  mqttClient.connect(clientId.c_str());
}

void publishGpsHttpFallback(const String& payload) {
  if (WiFi.status() != WL_CONNECTED) return;
  HTTPClient http;
  http.begin(wifiClient, FOG_INGEST_URL);
  http.addHeader("Content-Type", "application/json");
  http.POST(payload);
  http.end();
}

void setup() {
  Serial.begin(115200);
  gpsSerial.begin(9600);
  connectWifi();
  connectMqtt();
  Serial.println("Smart City Vehicle/Bus GPS Tracker initialized");
}

void loop() {
  while (gpsSerial.available() > 0) {
    gps.encode(gpsSerial.read());
  }

  connectWifi();
  connectMqtt();
  mqttClient.loop();

  unsigned long now = millis();
  if (now - lastPublishMs >= PUBLISH_INTERVAL_MS) {
    lastPublishMs = now;

    if (!gps.location.isValid()) {
      Serial.println("[GPS] Waiting for satellite fix...");
      return;
    }

    double lat = gps.location.lat();
    double lon = gps.location.lng();
    double speedKmh = gps.speed.isValid() ? gps.speed.kmph() : 0.0;
    double headingDeg = gps.course.isValid() ? gps.course.deg() : 0.0;
    int sats = gps.satellites.isValid() ? gps.satellites.value() : 0;

    String payload = "{";
    payload += "\"vehicleId\":\"" + String(VEHICLE_ID) + "\",";
    payload += "\"vehicleType\":\"city-bus\",";
    payload += "\"routeId\":\"" + String(ROUTE_ID) + "\",";
    payload += "\"lat\":" + String(lat, 6) + ",";
    payload += "\"lon\":" + String(lon, 6) + ",";
    payload += "\"speedKmh\":" + String(speedKmh, 1) + ",";
    payload += "\"headingDeg\":" + String(headingDeg, 1) + ",";
    payload += "\"satellites\":" + String(sats) + ",";
    payload += "\"capacity\":" + String(VEHICLE_CAPACITY) + ",";
    payload += "\"source\":\"esp8266-gps\"";
    payload += "}";

    String topic = "smartcity/vehicles/" + String(VEHICLE_ID) + "/gps";
    bool sentMqtt = mqttClient.connected() && mqttClient.publish(topic.c_str(), payload.c_str());
    if (!sentMqtt) {
      publishGpsHttpFallback(payload);
    }

    Serial.println("[GPS] " + payload);
  }
}
