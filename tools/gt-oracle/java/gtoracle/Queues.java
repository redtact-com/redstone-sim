package gtoracle;

import com.google.gson.JsonArray;
import com.google.gson.JsonObject;
import java.util.List;
import net.minecraft.core.BlockPos;
import net.minecraft.core.Registry;
import net.minecraft.core.registries.BuiltInRegistries;
import net.minecraft.server.level.ServerLevel;
import net.minecraft.world.level.ChunkPos;
import net.minecraft.world.level.chunk.LevelChunk;
import net.minecraft.world.ticks.LevelChunkTicks;
import net.minecraft.world.ticks.ScheduledTick;
import net.minecraft.world.ticks.TickContainerAccess;

// tick の境目の予約の列を読む (docs/research/18 §4.3・§7.2 の queue)。読むだけで、判断しない (判断は to-fixture.ts の queueProblems)。
//
// - 境目では、集めて実行する作業用の列は空なので、待っている予約は全部チャンクの入れ物にある (docs/vanilla/02 §4.4)
// - ブロックと流体の両方を読む。予約順の番号を 2 つで共有するので (02 §3.6)、片方だけでは番号の基準が決まらない
// - LevelChunkTicks.getAll は、読み込んだまま展開していない予約を返さない。count は数えるので、差を packedTicks に書く
// - 読むのは渡されたチャンクだけ。読み残しは、ディメンション全体の件数 (LevelTicks.count) と比べて見つける
// - 並びは優先度つきキューの内部の並びで、意味が無い。番号 (order) は生の値のまま書き、to-fixture.ts が並べて基準を引く
final class Queues {
   private Queues() {
   }

   static void record(final ServerLevel level, final List<ChunkPos> chunks, final JsonObject snapshot) {
      JsonArray queue = new JsonArray();
      int counted = 0;
      for (ChunkPos cp : chunks) {
         LevelChunk chunk = level.getChunk(cp.x(), cp.z());
         counted += chunk.getBlockTicks().count() + chunk.getFluidTicks().count();
         add(queue, level, "block", chunk.getBlockTicks(), BuiltInRegistries.BLOCK);
         add(queue, level, "fluid", chunk.getFluidTicks(), BuiltInRegistries.FLUID);
      }
      snapshot.add("queue", queue);
      snapshot.addProperty("levelTicks", level.getBlockTicks().count() + level.getFluidTicks().count());
      snapshot.addProperty("packedTicks", counted - queue.size());
   }

   private static <T> void add(
      final JsonArray out, final ServerLevel level, final String kind, final TickContainerAccess<T> container, final Registry<T> registry
   ) {
      if (!(container instanceof LevelChunkTicks<T> ticks)) {
         throw new IllegalStateException("予約の入れ物が LevelChunkTicks でない: " + container.getClass().getName());
      }
      for (ScheduledTick<T> tick : ticks.getAll().toList()) {
         BlockPos p = tick.pos();
         JsonArray pos = new JsonArray();
         pos.add(p.getX());
         pos.add(p.getY());
         pos.add(p.getZ());
         JsonObject entry = new JsonObject();
         entry.add("pos", pos);
         entry.addProperty(kind, String.valueOf(registry.getKey(tick.type())));
         entry.addProperty("delay", tick.triggerTick() - level.getGameTime());
         entry.addProperty("priority", tick.priority().getValue());
         entry.addProperty("order", tick.subTickOrder());
         out.add(entry);
      }
   }
}
