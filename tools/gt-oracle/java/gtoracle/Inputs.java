package gtoracle;

import com.google.gson.JsonArray;
import com.google.gson.JsonElement;
import com.google.gson.JsonObject;
import java.util.ArrayList;
import java.util.EnumMap;
import java.util.List;
import java.util.Map;
import net.minecraft.commands.CommandSource;
import net.minecraft.commands.CommandSourceStack;
import net.minecraft.commands.arguments.blocks.BlockStateParser;
import net.minecraft.core.BlockPos;
import net.minecraft.core.Direction;
import net.minecraft.core.registries.BuiltInRegistries;
import net.minecraft.gametest.framework.GameTestHelper;
import net.minecraft.network.chat.Component;
import net.minecraft.resources.Identifier;
import net.minecraft.server.MinecraftServer;
import net.minecraft.server.level.ServerLevel;
import net.minecraft.server.level.ServerPlayer;
import net.minecraft.world.InteractionHand;
import net.minecraft.world.InteractionResult;
import net.minecraft.world.item.BlockItem;
import net.minecraft.world.item.Item;
import net.minecraft.world.item.ItemStack;
import net.minecraft.world.item.PlaceOnWaterBlockItem;
import net.minecraft.world.item.ScaffoldingBlockItem;
import net.minecraft.world.item.SolidBucketItem;
import net.minecraft.world.item.context.BlockPlaceContext;
import net.minecraft.world.level.GameType;
import net.minecraft.world.level.block.Block;
import net.minecraft.world.level.block.DragonEggBlock;
import net.minecraft.world.level.block.NoteBlock;
import net.minecraft.world.level.block.RedStoneOreBlock;
import net.minecraft.world.level.block.state.BlockState;
import net.minecraft.world.phys.BlockHitResult;
import net.minecraft.world.phys.Vec3;
import net.minecraft.world.phys.shapes.CollisionContext;

// fixture の入力を 26.3 のサーバ側の入口へ入れる (docs/research/18 §4.4)。
//
// - use: 偽の ServerPlayer を 1 人作り、当たりの位置と面を明示して ServerPlayerGameMode.useItemOn を呼ぶ。
//   パケット処理 (ServerGamePacketListenerImpl.handleUseItemOn) が距離などを確かめた後に呼ぶのと同じ入口である。
//   視線の計算が無いので、今のハーネスの狙点・遮蔽・落下・spawn の失敗の罠が無い。
//   GameTestHelper.pullLever と pressButton は通常の使用の確かめを飛ばすので使わない。
//   偽プレイヤーは GameTestHelper.makeMockServerPlayer で作る (世界には入れない。R18 §4.5)。
//   手は空で、しゃがまない。今のハーネスの carpet の use once と同じく、空の手でブロックを使う経路を通る
// - place: use と同じ入口を、ブロックのアイテムを持たせた別の偽プレイヤーから呼ぶ (docs/vanilla の 04 §4.13・§8)。
//   押すマス・面・当たりの点・持ち物・向き・しゃがみは、定義の hand から取る。
//   体と頭の向きは毎回入れる (頭の向きを読む置く状態がある)。手としゃがみは、終わったら必ず戻す。
//   置く用はサバイバルにする。置けた時だけアイテムが減るので、押したブロックの「使う」が先に効いた時
//   (戻りの種類は同じ) と見分けられる
// - break: ServerPlayerGameMode の破壊の入口を直に呼ぶ (04 §4.14)。手は空。既定はクリエイティブ。
//   サバイバルは掘り終わりの瞬間だけを通り、掘る時間と Block.attack は通らない。実機の入口が通さない物は、呼ばずに失敗にする
//   GameTestHelper の置く・壊すの手助けは、経路が違うので使わない (04 §8)
//   place と break は、起きたことを記録するだけで、期待と違っても失敗にしない。照らすのは TS 側 (hand.ts)
// - setblock・summon・kill・item: 今のハーネスと同じコマンドの文字列を、プロセス内のコマンドの入口
//   (Commands.performPrefixedCommand) で実行する。rcon と同じコマンドの処理を通り、待ちが無い
//
// use の結果 (InteractionResult の種類) は記録するだけで、何も起きなくても失敗にしない。
// 狙いを外すことが無いので、何も起きないのは実機の答えである (素手で鉄のドアを使う door-desync など)。
// コマンドが失敗したときは例外にする。黙って進むと、写し方の誤りで「何も起きない」系列を正解として書いてしまう
// (今のハーネスの #242 の穴と同じ)。それ以外の action (step・container・tp・lectern) は O2 で写す。
// gen-datapack.ts が先に止める
final class Inputs {
   private final GameTestHelper helper;
   private final ServerLevel level;
   private final MinecraftServer server;
   private ServerPlayer player;
   /** 置く用。use 用と分ける (手に物が残ると、後の use が置く道へ入る) */
   private ServerPlayer placer;
   /** 壊す用。モードごとに 1 人 */
   private final Map<GameType, ServerPlayer> breakers = new EnumMap<>(GameType.class);

   Inputs(final GameTestHelper helper) {
      this.helper = helper;
      this.level = helper.getLevel();
      this.server = this.level.getServer();
   }

   JsonObject apply(final JsonObject input) {
      String action = input.get("action").getAsString();
      BlockPos p = Driver.pos(input.getAsJsonArray("pos"));
      JsonObject log = new JsonObject();
      log.addProperty("tick", input.get("tick").getAsInt());
      log.addProperty("action", action);
      log.add("pos", input.getAsJsonArray("pos"));
      switch (action) {
         case "use" -> {
         InteractionResult r = this.use(p);
         log.addProperty("result", r.getClass().getSimpleName());
         log.addProperty("consumesAction", r.consumesAction());
      }
         case "place" -> this.place(input.getAsJsonObject("hand"), log);
         case "break" -> this.breakBlock(p, input.has("hand") ? input.getAsJsonObject("hand") : new JsonObject(), log);
         case "setblock" -> {
            if (!input.has("block")) {
               throw new IllegalArgumentException("setblock に block が無い");
            }
            log.add("command", this.command("setblock " + xyz(p) + " " + input.get("block").getAsString()));
         }
         case "summon" -> log.add("command", this.command("summon minecart " + (p.getX() + 0.5) + " " + p.getY() + " " + (p.getZ() + 0.5)));
         case "kill" -> log.add("command", this.command(
            "kill @e[type=minecart,x=" + p.getX() + ",y=" + p.getY() + ",z=" + p.getZ() + ",distance=..2]"));
         case "item" -> {
            int slot = input.has("slot") ? input.get("slot").getAsInt() : 0;
            int count = input.has("count") ? input.get("count").getAsInt() : 1;
            String item = input.has("item") ? input.get("item").getAsString() : "minecraft:stone";
            log.add("command", this.command("item replace block " + xyz(p) + " container." + slot + " with " + item + " " + count));
         }
         default -> throw new UnsupportedOperationException("action " + action + " はまだ写していない (O2)");
      }
      return log;
   }

   /**
    * 定義の items をコンテナに入れる。数値は旧形式 (丸石を slot 0 に n 個)、配列はスロット指定 (#194)。
    * 今のハーネスと同じく /item replace の経路を通す
    */
   void fillContainer(final BlockPos p, final JsonElement items) {
      List<String[]> specs = new ArrayList<>();
      if (items.isJsonPrimitive()) {
         int n = items.getAsInt();
         if (n > 0) {
            specs.add(new String[]{"0", "minecraft:cobblestone", Integer.toString(n)});
         }
      } else {
         JsonArray arr = items.getAsJsonArray();
         for (JsonElement e : arr) {
            JsonObject it = e.getAsJsonObject();
            String id = it.get("id").getAsString();
            specs.add(new String[]{it.get("slot").getAsString(), id.contains(":") ? id : "minecraft:" + id, it.get("count").getAsString()});
         }
      }
      for (String[] s : specs) {
         this.command("item replace block " + xyz(p) + " container." + s[0] + " with " + s[1] + " " + s[2]);
      }
   }

   private InteractionResult use(final BlockPos p) {
      if (this.player == null) {
         this.player = (ServerPlayer)this.helper.makeMockServerPlayer(GameType.SURVIVAL);
      }
      // 当たりはブロックの中心・上の面。空の手での使用は当たりの位置を読まない部品だけを今は撮る
      BlockHitResult hit = new BlockHitResult(Vec3.atCenterOf(p), Direction.UP, p, false);
      return this.player.gameMode.useItemOn(
         this.player, this.level, this.player.getItemInHand(InteractionHand.MAIN_HAND), InteractionHand.MAIN_HAND, hit);
   }

   private void place(final JsonObject hand, final JsonObject log) {
      if (this.placer == null) {
         this.placer = (ServerPlayer)this.helper.makeMockServerPlayer(GameType.SURVIVAL);
      }
      BlockPos on = Driver.pos(hand.getAsJsonArray("on"));
      Direction face = Direction.byName(hand.get("face").getAsString());
      if (face == null) {
         throw new IllegalArgumentException("面の名前でない: " + hand.get("face").getAsString());
      }
      ItemStack stack = new ItemStack(placeable(hand.get("item").getAsString()));
      BlockHitResult hit = new BlockHitResult(hitPoint(hand, on, face), face, on, false);
      float yaw = hand.has("yaw") ? hand.get("yaw").getAsFloat() : 0.0F;
      this.placer.setYRot(yaw);
      this.placer.setYHeadRot(yaw);
      this.placer.setXRot(hand.has("pitch") ? hand.get("pitch").getAsFloat() : 0.0F);
      this.placer.setShiftKeyDown(hand.has("sneak") && hand.get("sneak").getAsBoolean());
      this.placer.setItemInHand(InteractionHand.MAIN_HAND, stack);
      try {
         // 置く先のマスは、呼ぶ前の世界で決まる (04 §4.13「置く先のマス」)
         BlockPos target = new BlockPlaceContext(this.placer, InteractionHand.MAIN_HAND, stack, hit).getClickedPos();
         JsonArray t = new JsonArray();
         t.add(target.getX());
         t.add(target.getY());
         t.add(target.getZ());
         log.add("target", t);
         // 実機の狙いは輪郭の形に当てる。空気や水のように空なら、操作では押せない
         log.addProperty("pressed", this.stateAt(on));
         log.addProperty("pressedEmpty", this.level.getBlockState(on).getShape(this.level, on, CollisionContext.of(this.placer)).isEmpty());
         log.addProperty("before", this.stateAt(target));
         InteractionResult r = this.placer.gameMode.useItemOn(this.placer, this.level, stack, InteractionHand.MAIN_HAND, hit);
         log.addProperty("result", r.getClass().getSimpleName());
         log.addProperty("handEmpty", this.placer.getMainHandItem().isEmpty());
         log.addProperty("block", this.stateAt(target));
      } finally {
         this.placer.setItemInHand(InteractionHand.MAIN_HAND, ItemStack.EMPTY);
         this.placer.setShiftKeyDown(false);
      }
   }

   /** 利き手に持たせるアイテム。置く先のマスが上の決め方とずれる物と、手が空にならない物は断る */
   private static Item placeable(final String name) {
      Item item = BuiltInRegistries.ITEM.getValue(Identifier.withDefaultNamespace(name));
      if (!(item instanceof BlockItem)) {
         throw new IllegalArgumentException("ブロックのアイテムでない: " + name);
      }
      if (item instanceof ScaffoldingBlockItem || item instanceof PlaceOnWaterBlockItem || item instanceof SolidBucketItem) {
         throw new IllegalArgumentException("まだ写していないアイテム: " + name);
      }
      return item;
   }

   /** 当たりの点。hit は押すマスの中の位置 (0〜1) で、無ければ押す面の中心 */
   private static Vec3 hitPoint(final JsonObject hand, final BlockPos on, final Direction face) {
      if (!hand.has("hit")) {
         return Vec3.atCenterOf(on).relative(face, 0.5);
      }
      JsonArray h = hand.getAsJsonArray("hit");
      return new Vec3(on.getX() + h.get(0).getAsDouble(), on.getY() + h.get(1).getAsDouble(), on.getZ() + h.get(2).getAsDouble());
   }

   private void breakBlock(final BlockPos p, final JsonObject hand, final JsonObject log) {
      boolean survival = hand.has("mode") && hand.get("mode").getAsString().equals("survival");
      GameType mode = survival ? GameType.SURVIVAL : GameType.CREATIVE;
      ServerPlayer who = this.breakers.computeIfAbsent(mode, m -> (ServerPlayer)this.helper.makeMockServerPlayer(m));
      BlockState state = this.level.getBlockState(p);
      if (survival) {
         Block block = state.getBlock();
         // 掘り始めで止まる物 (空気)・掘りきれない物・掘り始めに Block.attack が呼ばれる物は、この入口だけでは写せない
         if (state.isAir() || state.getDestroyProgress(who, this.level, p) <= 0.0F
            || block instanceof NoteBlock || block instanceof RedStoneOreBlock || block instanceof DragonEggBlock) {
            throw new IllegalArgumentException("サバイバルの破壊では写せない: " + this.stateAt(p));
         }
      }
      log.addProperty("mode", who.gameMode().getName());
      log.addProperty("before", this.stateAt(p));
      log.addProperty("result", who.gameMode.destroyBlock(p));
      log.addProperty("block", this.stateAt(p));
   }

   private String stateAt(final BlockPos p) {
      return BlockStateParser.serialize(this.level.getBlockState(p));
   }

   /** コマンドを 1 本実行する。結果の値と返ってきた文を記録し、失敗なら例外にする */
   private JsonObject command(final String cmd) {
      List<String> messages = new ArrayList<>();
      boolean[] done = new boolean[1];
      boolean[] ok = new boolean[1];
      int[] value = new int[1];
      CommandSource collector = new CommandSource() {
         @Override
         public void sendSystemMessage(final Component message) {
            messages.add(message.getString());
         }

         @Override
         public boolean acceptsSuccess() {
            return true;
         }

         @Override
         public boolean acceptsFailure() {
            return true;
         }

         @Override
         public boolean shouldInformAdmins() {
            return false;
         }
      };
      CommandSourceStack source = this.server.createCommandSourceStack()
         .withSource(collector)
         .withLevel(this.level)
         .withCallback((success, result) -> {
            done[0] = true;
            ok[0] = success;
            value[0] = result;
         });
      this.server.getCommands().performPrefixedCommand(source, cmd);
      JsonObject log = new JsonObject();
      log.addProperty("text", cmd);
      log.addProperty("success", done[0] && ok[0]);
      log.addProperty("result", value[0]);
      JsonArray msgs = new JsonArray();
      messages.forEach(msgs::add);
      log.add("messages", msgs);
      if (!done[0] || !ok[0]) {
         throw new IllegalStateException("コマンドが失敗した: /" + cmd + " → " + String.join(" / ", messages));
      }
      return log;
   }

   private static String xyz(final BlockPos p) {
      return p.getX() + " " + p.getY() + " " + p.getZ();
   }
}
