import { createBottomTabNavigator } from "@react-navigation/bottom-tabs";
import { createNativeStackNavigator, type NativeStackScreenProps } from "@react-navigation/native-stack";
import { useState } from "react";
import { StyleSheet, Text, TouchableOpacity, View } from "react-native";

/**
 * Ours, not copied from the e2e-inc monorepo (like Control Inventory). It
 * gates a test's tap sent while a native stack push is still running, on a
 * control that did not move: the tab bar sits outside the stack, so its
 * buttons stay put through a push, and both steps place their Continue
 * button, with the same test id and label, at the same spot. The push fades
 * in place, so the new Continue is where the old one was from its first
 * frame, and Android keeps the old step in the tree until the push ends. A
 * tap sent while the push runs can miss: iOS ignores touches during a
 * navigation transition, and on Android the old step is still there.
 */

type Steps = { "Step One": undefined; "Step Two": undefined };

function ContinueButton({ onPress }: { onPress: () => void }) {
  return (
    <View style={styles.footer}>
      <TouchableOpacity testID="stack-continue" style={styles.button} onPress={onPress}>
        <Text style={styles.buttonText}>Continue</Text>
      </TouchableOpacity>
    </View>
  );
}

function StepOne({ navigation }: NativeStackScreenProps<Steps, "Step One">) {
  return (
    <View testID="stack-step-one" style={styles.container}>
      <Text style={styles.title}>Step one</Text>
      <Text style={styles.hint}>Continue pushes step two.</Text>
      <ContinueButton onPress={() => navigation.navigate("Step Two")} />
    </View>
  );
}

function StepTwo() {
  const [done, setDone] = useState(false);
  return (
    <View testID="stack-step-two" style={styles.container}>
      <Text style={styles.title}>Step two</Text>
      {done ? (
        <Text testID="success-message" style={styles.successText}>
          Step two complete
        </Text>
      ) : (
        <Text style={styles.hint}>Continue completes the flow.</Text>
      )}
      <ContinueButton onPress={() => setDone(true)} />
    </View>
  );
}

const Stack = createNativeStackNavigator<Steps>();

function StepsTab() {
  return (
    <Stack.Navigator screenOptions={{ animation: "fade" }}>
      <Stack.Screen name="Step One" component={StepOne} />
      <Stack.Screen name="Step Two" component={StepTwo} />
    </Stack.Navigator>
  );
}

function InboxTab() {
  return (
    <View style={styles.container}>
      <Text testID="inbox-tab-content" style={styles.title}>
        Inbox
      </Text>
    </View>
  );
}

const Tab = createBottomTabNavigator();

export default function StackTransitions() {
  return (
    <Tab.Navigator>
      <Tab.Screen
        name="Steps"
        component={StepsTab}
        options={{ headerShown: false, tabBarButtonTestID: "tab-steps" }}
      />
      <Tab.Screen name="Inbox" component={InboxTab} options={{ tabBarButtonTestID: "tab-inbox" }} />
    </Tab.Navigator>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
    alignItems: "center",
    padding: 24,
    gap: 8,
    backgroundColor: "#fff",
  },
  title: {
    fontSize: 20,
    fontWeight: "600",
  },
  hint: {
    fontSize: 13,
    color: "#666",
    textAlign: "center",
  },
  footer: {
    position: "absolute",
    left: 24,
    right: 24,
    bottom: 24,
  },
  button: {
    alignItems: "center",
    backgroundColor: "#111",
    borderRadius: 8,
    paddingVertical: 12,
  },
  buttonText: {
    color: "#fff",
    fontSize: 16,
    fontWeight: "600",
  },
  successText: {
    fontSize: 20,
    fontWeight: "600",
    color: "#0a0",
  },
});
