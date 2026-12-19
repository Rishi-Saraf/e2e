import { useState } from "react";
import { FlatList, StyleSheet, Text, TouchableOpacity, View } from "react-native";

const TOTAL_ROWS = 100;
const ROW_HEIGHT = 56;

const rows = Array.from({ length: TOTAL_ROWS }, (_, i) => i + 1);

/**
 * A long virtualized list under a fixed header that shows which row last
 * received `onPress` and how many presses arrived. A tap step can pass while
 * the touch only stops a gliding list (#3165), so the deterministic suite
 * reads the header to prove that each press reached the app. The header sits
 * outside the list, where a scroll cannot move it. Not a hard surface.
 *
 * Ours, not copied from the e2e-inc monorepo (like Control Inventory).
 */
export default function TapAfterScroll() {
  const [lastPressed, setLastPressed] = useState<number | null>(null);
  const [presses, setPresses] = useState(0);

  return (
    <View style={styles.screen}>
      <View style={styles.pressFeedback}>
        <Text testID="scroll-tap-last-pressed">
          Pressed: {lastPressed === null ? "none" : `row-${lastPressed}`}
        </Text>
        <Text testID="scroll-tap-press-count">Presses: {presses}</Text>
      </View>
      <FlatList
        testID="scroll-tap-list"
        data={rows}
        keyExtractor={(item) => String(item)}
        getItemLayout={(_, index) => ({
          length: ROW_HEIGHT,
          offset: ROW_HEIGHT * index,
          index,
        })}
        renderItem={({ item }) => (
          <TouchableOpacity
            testID={`row-${item}`}
            style={styles.row}
            onPress={() => {
              setLastPressed(item);
              setPresses((count) => count + 1);
            }}
          >
            <Text style={styles.rowText}>Row {item}</Text>
          </TouchableOpacity>
        )}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1 },
  pressFeedback: {
    height: 56,
    justifyContent: "center",
    paddingHorizontal: 8,
    backgroundColor: "#fff",
  },
  row: {
    height: ROW_HEIGHT,
    paddingHorizontal: 16,
    justifyContent: "center",
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: "#d0d0d0",
  },
  rowText: {
    fontSize: 16,
  },
});
